# Gateway Dockerfile
# Phase G: workspace-aware build (@sanctuary/shared via npm workspaces)
# Multi-stage build for minimal production image

# Shared Node/npm toolchain. npm 12.0.2+ is required by the root package policy.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-toolchain
ARG NPM_VERSION=12.0.2
RUN npm install --global --audit=false --fund=false "npm@$NPM_VERSION"

# Stage 1: Dependencies — install at the workspace root
FROM node-toolchain AS deps
WORKDIR /repo

# Copy root + workspace member package files first for layer caching.
COPY package*.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY gateway/package.json ./gateway/

# Workspace-aware install. --include-workspace-root pulls root devDeps
# (typescript, vitest, etc.) so the builder stage can compile.
RUN npm ci --strict-allow-scripts --include-workspace-root --ignore-scripts

# Stage 2: Runtime dependencies. The reviewed lockfile is projected to
# production edges (the same projection as the backend image) and installed
# for the gateway and shared workspaces only, so the image carries no other
# workspace's dependencies. Optional packages (the firebase-admin firestore and
# storage chain) are not used by gateway push flows.
FROM node-toolchain AS gateway-runtime-deps
WORKDIR /repo
COPY package*.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY gateway/package.json ./gateway/
COPY server/scripts/project-runtime-dependencies.cjs ./server/scripts/
RUN node server/scripts/project-runtime-dependencies.cjs /runtime application
WORKDIR /runtime
RUN npm ci --workspace gateway --workspace shared --omit=dev --omit=optional --ignore-scripts --audit=false --fund=false

# Stage 3: Builder
FROM node-toolchain AS builder
WORKDIR /repo

COPY --from=deps /repo/node_modules ./node_modules
COPY --from=deps /repo/package*.json ./
COPY --from=deps /repo/server/package.json ./server/
COPY --from=deps /repo/gateway ./gateway

# Copy shared source (deps stage only has package.json).
COPY shared ./shared

# Build shared first (gateway imports from @sanctuary/shared/dist).
RUN npm --workspace shared run build

# Build gateway.
COPY gateway/tsconfig.json ./gateway/
COPY gateway/src ./gateway/src

WORKDIR /repo/gateway
RUN npm run build

# Stage 4: Production
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runner
# Runtime entrypoints use Node or the locally installed Prisma CLI, never npm.
# Exclude the base image's unused package manager and its vulnerable bundle.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# Apply the supported Alpine OpenSSL security patches without moving the base tag.
RUN apk add --no-cache --upgrade libcrypto3 libssl3
WORKDIR /app

RUN apk add --no-cache dumb-init

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 gateway

# Copy gateway runtime artifacts.
COPY --chown=gateway:nodejs --from=builder /repo/gateway/dist ./dist
COPY --chown=gateway:nodejs --from=builder /repo/gateway/package.json ./

# Strategy (c) per v3.1 plan: materialize the workspace symlink as a real
# directory containing only what shared exports (package.json + dist/).
COPY --chown=gateway:nodejs --from=gateway-runtime-deps /runtime/node_modules ./node_modules
RUN rm -rf /app/node_modules/@sanctuary/shared && \
    install -d -o gateway -g nodejs /app/node_modules/@sanctuary/shared
COPY --chown=gateway:nodejs --from=builder /repo/shared/package.json /app/node_modules/@sanctuary/shared/package.json
COPY --chown=gateway:nodejs --from=builder /repo/shared/dist /app/node_modules/@sanctuary/shared/dist

ARG SANCTUARY_SOURCE_COMMIT
ARG SANCTUARY_IMAGE_LOCK_SHA256
ARG SANCTUARY_BUILD_VERSION
ARG SANCTUARY_BUILD_ID
RUN test -n "$SANCTUARY_SOURCE_COMMIT" \
    && test "$SANCTUARY_SOURCE_COMMIT" != unknown \
    && test -n "$SANCTUARY_IMAGE_LOCK_SHA256" \
    && test "$SANCTUARY_IMAGE_LOCK_SHA256" != unknown \
    && test -n "$SANCTUARY_BUILD_VERSION" \
    && test "$SANCTUARY_BUILD_VERSION" != unknown \
    && test -n "$SANCTUARY_BUILD_ID" \
    && test "$SANCTUARY_BUILD_ID" != unknown
LABEL org.opencontainers.image.source="https://github.com/nekoguntai-castle/sanctuary" \
      org.opencontainers.image.version="$SANCTUARY_BUILD_VERSION" \
      org.opencontainers.image.revision="$SANCTUARY_SOURCE_COMMIT" \
      io.sanctuary.build-id="$SANCTUARY_BUILD_ID" \
      dev.sanctuary.image-lock-sha256="$SANCTUARY_IMAGE_LOCK_SHA256"

USER gateway
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:4000/health || exit 1

ENTRYPOINT ["dumb-init", "--"]

# Gateway tsconfig keeps rootDir at ".." so the emit shape is dist/gateway/src/...
CMD ["node", "dist/gateway/src/index.js"]
