# syntax=docker/dockerfile:1
# Browser end-to-end tests. Not part of the runtime image.
# Build context must contain dist/release/p2ptransfer (run `make release` first).

# Pin the Playwright image to the test dependency version.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /e2e
COPY e2e/package.json e2e/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY e2e ./
COPY web /web
COPY dist/release/p2ptransfer /usr/local/bin/p2ptransfer
ENV P2PTRANSFER_SERVER_BIN=/usr/local/bin/p2ptransfer
CMD ["npx", "playwright", "test"]
