############################################
# Builder: compile backend into standalone binary (Bun 1.5 AOT)
############################################
FROM oven/bun:1.5.0-debian AS builder
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY backend ./backend
COPY common ./common
RUN bun compile ./backend/index.ts --outfile /app/arbour

############################################
# System base: Debian Trixie + Docker CLI + skopeo + dumb-init
############################################
FROM debian:trixie-slim AS system-base
RUN apt-get update && apt-get install --yes --no-install-recommends \
        ca-certificates \
        curl \
        gnupg \
        dumb-init \
        skopeo \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg \
        | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian $(. /etc/os-release && echo \"$VERSION_CODENAME\") stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
        docker-ce-cli \
        docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

############################################
# Release image (frontend-dist must be pre-built in build context)
############################################
FROM system-base AS release
WORKDIR /app
COPY --from=builder /app/arbour ./arbour
COPY frontend-dist ./frontend-dist
RUN mkdir -p ./data

VOLUME /app/data
EXPOSE 5001
HEALTHCHECK --interval=60s --timeout=30s --start-period=60s --retries=5 \
    CMD ["/app/arbour", "--healthcheck"]
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["/app/arbour"]
