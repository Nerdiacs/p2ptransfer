# syntax=docker/dockerfile:1
# Development image for `make run`. Source is mounted read-only at runtime;
# the supervisor builds the dev frontend and server inside the container.
FROM golang:1.27.3-bookworm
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
