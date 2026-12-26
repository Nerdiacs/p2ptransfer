# syntax=docker/dockerfile:1
# Packages the release binary built by `make release` into a minimal runtime
# image. The binary embeds the minified frontend from dist/release/web.

ARG RUNTIME_IMAGE=gcr.io/distroless/static-debian12:nonroot
FROM ${RUNTIME_IMAGE} AS runtime
COPY dist/release/p2pft /usr/local/bin/p2pft
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/p2pft"]
