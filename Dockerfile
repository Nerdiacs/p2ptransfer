# syntax=docker/dockerfile:1
# Packages the release binary built by `make release` into a minimal runtime
# image. The binary embeds the minified frontend from dist/release/web.

ARG RUNTIME_IMAGE=gcr.io/distroless/static-debian12:nonroot
FROM ${RUNTIME_IMAGE} AS runtime
COPY dist/release/p2ptransfer /usr/local/bin/p2ptransfer
USER nonroot:nonroot
EXPOSE 8080
EXPOSE 3478/udp
ENTRYPOINT ["/usr/local/bin/p2ptransfer"]

# Development image for `make run`. The source is mounted read-only at runtime;
# the supervisor builds the dev frontend and server inside the container.
FROM golang:1.27.3-bookworm AS dev
ENV CGO_ENABLED=0 GOFLAGS=-mod=readonly GOTOOLCHAIN=local
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY tools/minify/go.mod tools/minify/go.sum ./tools/minify/
RUN cd tools/minify && go mod download
COPY tools/dev ./tools/dev
RUN cd tools/dev && go build -trimpath -buildvcs=false -o /usr/local/bin/p2ptransfer-dev .
ENV GOPROXY=off HOME=/tmp GOCACHE=/tmp/go-cache
WORKDIR /src
ENTRYPOINT ["/usr/local/bin/p2ptransfer-dev"]
