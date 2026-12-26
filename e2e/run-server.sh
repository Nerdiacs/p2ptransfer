#!/bin/sh
# Starts the relay for Playwright. Set P2PFT_SERVER_BIN in the E2E container;
# otherwise Go is used from the checkout (development convenience).
set -eu
cd "$(dirname "$0")/.."
if [ -n "${P2PFT_SERVER_BIN:-}" ]; then
  exec "$P2PFT_SERVER_BIN"
fi
exec go run ./cmd/p2pft
