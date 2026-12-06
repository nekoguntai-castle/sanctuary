FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
ARG NPM_VERSION=12.0.2
RUN apk add --no-cache bash git openssl python3 make g++ linux-headers eudev-dev \
    && npm install --global --audit=false --fund=false "npm@$NPM_VERSION"
WORKDIR /repo
# Copy workspace manifests first so source edits reuse the npm ci layer.
COPY package*.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY gateway/package.json ./gateway/
COPY server/prisma ./server/prisma/
COPY server/prisma.config.ts ./server/
RUN npm ci --strict-allow-scripts --audit=false --fund=false
COPY . .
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
WORKDIR /repo/server
