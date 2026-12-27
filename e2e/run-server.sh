#!/bin/sh
# Starts the relay for Playwright. Set P2PTRANSFER_SERVER_BIN in the E2E container;
# otherwise the release build is compiled from the checkout (run `make release`
# to generate dist/release/web first).
set -eu
cd "$(dirname "$0")/.."
if [ -n "${P2PTRANSFER_SERVER_BIN:-}" ]; then
  exec "$P2PTRANSFER_SERVER_BIN"
fi
exec go run ./cmd/p2ptransfer
