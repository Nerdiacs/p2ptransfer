# syntax=docker/dockerfile:1
# Browser end-to-end tests. Not part of the runtime image.
FROM golang:1.27.3-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY tools/minify/go.mod tools/minify/go.sum ./tools/minify/
RUN cd tools/minify && go mod download
COPY tools/minify ./tools/minify
COPY web ./web
RUN cd tools/minify && CGO_ENABLED=0 go run . -web ../../web -out ../../web/dist
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -o /out/p2pft ./cmd/p2pft

# Pin the Playwright image to the test dependency version.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /e2e
COPY e2e/package.json e2e/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY e2e ./
COPY web /web
COPY --from=build /out/p2pft /usr/local/bin/p2pft
ENV P2PFT_SERVER_BIN=/usr/local/bin/p2pft
CMD ["npx", "playwright", "test"]
