# Crewkat standalone server — Docker image for Render.
#
# Build stage compiles the server action bundle, the privileged-handler
# bundle (PDF via pdftoppm, Resend email, Stripe), and the React client from
# the app source snapshot in ./app.
#
# NOTE on HATCH_SPACES_BUILD_DRIVER: the vendored SDK's client builder
# refuses hand-invoked builds outside the artifact pipeline. Setting this
# variable is the supported switch for self-hosted builds; it only affects
# this image build and never touches the live private web artifact.

# F-28 (security audit 2026-12-19): the Bun base image is pinned by
# digest (manifest list for oven/bun:1, verified 2026-12-19) — a mutable
# tag would let a re-pushed or compromised tag change the runtime under
# an unchanged Dockerfile. Bump deliberately: update the digest with
# the version bump.
FROM oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS build
WORKDIR /build

# Install dependencies first (cached layer). package.json references the
# vendored SDK as file:../vendor/space-sdk.tgz, so the tarball must land at
# /build/vendor/space-sdk.tgz. NOTE: a COPY destination containing "../"
# proved unreliable on some builders (the tarball silently missed its target
# and `bun install` failed) — stage everything with plain relative paths.
COPY app/package.json app/bun.lock ./app/
COPY vendor/space-sdk.tgz ./vendor/space-sdk.tgz
WORKDIR /build/app
RUN bun install --frozen-lockfile

# Full source, then compile the bundles.
WORKDIR /build
COPY app/ ./app/
WORKDIR /build/app
RUN bun run build:server && bun run build:privileged
RUN HATCH_SPACES_BUILD_DRIVER=1 bun run build:client

# Runtime stage: Bun + poppler-utils (pdftoppm for PDF page previews),
# the standalone harness, compiled bundles, and migrations.
FROM oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8

RUN apt-get update \
  && apt-get install -y --no-install-recommends poppler-utils ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /srv

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY server.mjs ./
COPY --from=build /build/app/server/dist ./app/server/dist
COPY --from=build /build/app/client/dist ./app/client/dist
COPY --from=build /build/app/office/dist ./app/office/dist
COPY --from=build /build/app/drizzle ./app/drizzle

# /data is the Render persistent disk (see render.yaml): app.db + blobs live here.
ENV DATA_DIR=/data \
    PORT=3000 \
    NODE_ENV=production

EXPOSE 3000

# F-28: never run as root — a server RCE would otherwise own /data
# outright. The oven/bun image ships an unprivileged "bun" user
# (uid 1000). /srv only needs read access; /data is created owned by
# bun here, but Render mounts the persistent disk over it — the disk
# must be writable by uid 1000 or the server cannot open its database
# (verify on the first deploy after this change; if Render mounts the
# disk root-owned with no write for others, chown it via a one-off
# root shell before switching the service over).
RUN mkdir -p /data && chown -R bun:bun /srv /data
USER bun

CMD ["bun", "server.mjs"]
