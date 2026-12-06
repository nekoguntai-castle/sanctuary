# =============================================
# Sanctuary Frontend - Multi-stage Dockerfile
# Optimized for fast builds with better layer caching
# =============================================

# Shared Node/npm toolchain. npm 12.0.2+ is required for package.json's
# allowScripts policy; both dependency and build stages inherit this layer.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-toolchain
ARG NPM_VERSION=12.0.2
RUN npm install --global --audit=false --fund=false "npm@$NPM_VERSION"

# Stage 1a: Workspace dependency install (never busted by server/prisma or husky edits)
FROM node-toolchain AS deps-base
WORKDIR /app

# Install shell, Python, and build tools used by native dependencies and the
# repository-wide frontend test contract.
RUN apk add --no-cache bash python3 make g++ linux-headers eudev-dev

# Copy only npm workspace manifests before installation so source/schema edits
# never bust the dependency layer, and skip server/husky lifecycle scripts.
COPY package*.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY gateway/package.json ./gateway/

# Install dependencies
RUN npm ci --strict-allow-scripts --ignore-scripts

# Stage 1b: Test-contract dependency target (used by docker/compose/test.yml)
FROM deps-base AS deps
COPY server/prisma ./server/prisma
COPY server/.husky ./server/.husky

# Stage 2: Builder
FROM node-toolchain AS builder
WORKDIR /app

# Copy dependencies from deps-base stage so production builds skip test-contract layers
COPY --from=deps-base /app/node_modules ./node_modules
COPY --from=deps-base /app/package*.json ./

# Copy only frontend build inputs so server/docs/test edits never bust vite build.
COPY config/tooling ./config/tooling
COPY shared ./shared
COPY src ./src

# Build argument for API URL (can be overridden at build time)
ARG VITE_API_URL
ENV VITE_API_URL=${VITE_API_URL}

# Build the application
RUN npm run build

# Stage 3: Production with Nginx
FROM nginx:alpine@sha256:4a73073bd557c65b759505da037898b61f1be6cbcc3c2c3aeac22d2a470c1752 AS runner

# Install envsubst for runtime environment variable substitution
RUN apk add --no-cache gettext

# Create non-root user for nginx
RUN addgroup -g 1001 -S sanctuary && \
    adduser -S -D -H -u 1001 -h /var/cache/nginx -s /sbin/nologin -G sanctuary sanctuary

# Copy custom nginx configuration
COPY docker/nginx/nginx.conf /etc/nginx/nginx.conf
COPY docker/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY docker/nginx/default-ssl.conf.template /etc/nginx/templates/default-ssl.conf.template

# Create SSL directory (certificates mounted at runtime)
RUN mkdir -p /etc/nginx/ssl

# Copy built assets from builder
COPY --from=builder /app/dist /usr/share/nginx/html

# Copy entrypoint script
COPY docker/nginx/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Set proper permissions
RUN chown -R sanctuary:sanctuary /usr/share/nginx/html && \
    chown -R sanctuary:sanctuary /var/cache/nginx && \
    chown -R sanctuary:sanctuary /var/log/nginx && \
    touch /var/run/nginx.pid && \
    chown -R sanctuary:sanctuary /var/run/nginx.pid && \
    chown -R sanctuary:sanctuary /etc/nginx/conf.d && \
    chown -R sanctuary:sanctuary /etc/nginx/ssl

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

# Expose ports (HTTP and HTTPS)
EXPOSE 8080 8443

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

# Run nginx as the non-root runtime user created above. The nginx templates
# listen on high internal ports so no privileged bind is required.
USER sanctuary

# Use custom entrypoint
ENTRYPOINT ["/docker-entrypoint.sh"]

# Start nginx
CMD ["nginx", "-g", "daemon off;"]
