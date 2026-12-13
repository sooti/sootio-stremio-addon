# stremthru <tag> + local peer-pull de-dup/bound patch (see peer-pull-singleflight.patch
# and the ROOT CAUSE notes in ../stremthru-container.sh). Built by that script:
#   docker build -t stremthru-local:<tag>-pullfix --build-arg STREMTHRU_TAG=<tag> scripts/stremthru-pullfix
# Only internal/buddy/torrent.go differs from upstream; drop this once upstream
# de-duplicates concurrent peer pulls.
ARG STREMTHRU_TAG=0.105.4

FROM alpine:3.21 AS src
ARG STREMTHRU_TAG
RUN apk add --no-cache curl patch
WORKDIR /src
COPY peer-pull-singleflight.patch /tmp/
RUN curl -fsSL "https://github.com/MunifTanjim/stremthru/archive/refs/tags/${STREMTHRU_TAG}.tar.gz" \
      | tar xz --strip-components=1 \
 && patch -p1 < /tmp/peer-pull-singleflight.patch

FROM node:22-alpine AS dash
RUN corepack enable
WORKDIR /src
COPY --from=src /src .
RUN pnpm install --frozen-lockfile && pnpm run dash:build

FROM golang:1.26-alpine AS builder
RUN apk add --no-cache gcc musl-dev
WORKDIR /workspace
COPY --from=src /src/go.mod /src/go.sum ./
RUN go mod download
COPY --from=src /src/ ./
COPY --from=dash /src/apps/dash/.output/public/ ./internal/dash/fs/
# libstdc++ for the cgo link (upstream uses zig); builder and runtime are both alpine 3.24
RUN apk add --no-cache g++
ENV CGO_ENABLED=1
RUN go build --tags 'sqlite_fts5,sqlite_stat4' -ldflags='-s -w -linkmode external' -o stremthru

# Upstream's runtime image (tini, git, ffmpeg, mimalloc LD_PRELOAD) with our binary.
FROM muniftanjim/stremthru:${STREMTHRU_TAG}
COPY --from=builder /workspace/stremthru /app/stremthru
