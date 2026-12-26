# syntax=docker/dockerfile:1
# Multi-stage build. No local Go/Node toolchain is required.

# 1) Minify and hash the hand-written frontend.
FROM golang:1.27.3-bookworm AS assets
WORKDIR /src
COPY tools/minify/go.mod tools/minify/go.sum ./tools/minify/
RUN cd tools/minify && go mod download
COPY tools/minify ./tools/minify
COPY web ./web
RUN cd tools/minify && CGO_ENABLED=0 go run . -web ../../web -out ../../web/dist

# 2) Compile the static scanner-free server with the embedded frontend.
FROM golang:1.27.3-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web/embed.go ./web/embed.go
COPY --from=assets /src/web/dist ./web/dist
ARG VERSION=dev
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/p2pft ./cmd/p2pft

# 3) Minimal runtime: no shell, no package manager, non-root, read-only friendly.
FROM gcr.io/distroless/static-debian12:nonroot AS runtime
COPY --from=build /out/p2pft /usr/local/bin/p2pft
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/p2pft"]
