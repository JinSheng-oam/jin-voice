FROM golang:1.26-bookworm AS voice-builder
WORKDIR /src
COPY server-go/go.mod server-go/go.sum ./
RUN go mod download
COPY server-go/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /jinvoice-voice .

# 前端构建阶段：pnpm 工作区，使用仓库根 pnpm-lock.yaml
FROM node:22-bookworm-slim AS client-builder

RUN npm install -g pnpm@11.24.0

WORKDIR /src
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY client/package.json client/
COPY server/package.json server/
RUN pnpm install --frozen-lockfile --filter client

COPY client/ ./client/

ENV VITE_GO_BACKEND=1
RUN pnpm --filter client run build

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=voice-builder /jinvoice-voice /usr/local/bin/jinvoice
COPY --from=client-builder /src/client/dist ./public/
COPY server/prisma/migrations ./migrations/
ARG JINVOICE_VERSION=""
ENV JINVOICE_VERSION=${JINVOICE_VERSION} JINVOICE_RUNTIME=production JINVOICE_GO_DATABASE=/app/data/dev.db JINVOICE_GO_PORT=5000
EXPOSE 5000 40100/udp
CMD ["/usr/local/bin/jinvoice"]
