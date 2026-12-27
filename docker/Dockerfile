# syntax=docker/dockerfile:1
# Packages the static, stripped release binary built by `make release`.
# The binary embeds the minified frontend from dist/release/web. The final
# stage has no shell, package manager or libc and no writable temp path.

FROM scratch
ARG SOURCE_URL=https://github.com/Nerdiacs/p2ptransfer
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="P2PTransfer" \
      org.opencontainers.image.description="Zero-knowledge browser P2P file transfer relay" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="GPL-3.0-only"
COPY --chmod=0555 dist/release/p2ptransfer /p2ptransfer
# Entry point for the optional stats volume. The initial ownership is copied
# into a fresh named volume when it is first mounted here.
COPY --chown=65532:65532 --chmod=0700 docker/state/ /var/lib/p2ptransfer/
USER 65532:65532
EXPOSE 8080
EXPOSE 3478/udp
ENTRYPOINT ["/p2ptransfer"]
