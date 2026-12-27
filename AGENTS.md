# AGENTS.md - read first

P2PTransfer (technical name `p2ptransfer`) is a zero-knowledge browser P2P file transfer. The Go relay only routes signaling; files never leave the two browsers except over an E2EE WebRTC DataChannel.

## Mandatory reading
- `SECURITY.md` - non-negotiable controls (SEC-01...SEC-19). Follow it for every change.
- `docs/threat-model.md` - trust boundaries, residual risks, honest limits.
- `docs/protocol.md` - normative wire/crypto/relay protocol; update on any protocol change.
- `docs/metadata-stripping.md` - metadata policy, allowlists, failure modes.
- `docs/copy-style.md` - ASCII hyphen-minus rule, product naming and honest copy.
- Folder-level `AGENTS.md` for every source area you touch.

## Hard rules
1. Never send files/manifests/names/hashes/keys/SAS to the relay or logs. No file upload endpoints.
2. No new runtime dependencies without strong reason; frontend runtime has zero packages. Build/test deps live in separate modules/images.
3. No `innerHTML`/`eval`/inline script/style/remote URLs. Strict CSP + Trusted Types are load-bearing.
4. Protocol/crypto/metadata changes need tests and updated docs/vectors. Keep test vectors cross-checked by Go stdlib (`internal/protocoltest`) and JS.
5. Use single sources of truth: `config.Config`/env loader, `docs/protocol.md` + constants in `web/src/core/*` (including `limits.js`), `web/src/strip/report.js` categories, `web/src/i18n/{en,de}.js`, `web/src/app.css` tokens, `web/tests/fixtures.mjs`, `web/tests/vectors/*`, and root `VERSION` for release/image versions.
6. Update the touched feature folder's `AGENTS.md` (and add one for any new source folder) in the same change. `make check-docs` checks presence.
7. `dist/` is generated output and git-ignored; never commit it. It holds `dist/release/{web,p2ptransfer}` and `dist/dev/{web,p2ptransfer}`. Go embeds `dist/release/web` by default and `dist/dev/web` with `-tags dev` via root `assets*.go`. Build assets before compiling/testing with Docker (`make build`, `make release`, `make dev`, `make assets` or `make test`) or `cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web`; never hand-edit `dist/`.
8. Use only the normal ASCII hyphen-minus `-` in copy, docs, comments, tests and commit messages. Never use em dashes, en dashes or other long dash variants; see `docs/copy-style.md`. The product name is `P2PTransfer`; use `p2ptransfer` for technical names and `P2PTRANSFER_*` for environment variables. Do not abbreviate the product name.
9. No test hooks in production bundles. Browser tests inject helpers via Playwright `addInitScript`/`routeWebSocket`.

## Commands
- `make` = help + Docker production build; `make help`; `make build`; `make release`; `make dev`; `make assets`; `make icons`; `make run`; `make test`; `make e2e`; `make check`; `make check-docs`; `make clean`. `make test` runs all Go/tool/Node suites in parallel across `JOBS` host cores (assets release first, then root Go tests); `make e2e` runs Playwright workers across `E2E_WORKERS` (default `JOBS`) with one isolated relay per worker. `make run` uses `tools/dev` to watch source, rebuild dev assets/server and restart with automatic browser reload; release builds exclude the dev-only reload code.
- Direct without Docker: build release assets into `dist/release/web` with `cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web`, then `go test -race ./...`; build dev assets with `-mode dev -out ../../dist/dev/web` and compile with `go build -tags dev ./cmd/p2ptransfer`; regenerate icons with `cd tools/icons && go run . -src ../../assets/logo_fullsize.png -out ../../web/static/pwa`; minify/icon/dev/release-helper tests `cd tools/minify && go test ./...`, `cd tools/icons && go test ./...`, `cd tools/dev && go test ./...`, `cd tools/release && go test ./...`; Node tests `cd web && node --test tests/*.test.mjs`; E2E `cd e2e && npx playwright test` (`P2PTRANSFER_E2E_WORKERS`/`P2PTRANSFER_E2E_PORT` adjust workers and base port).
- Go version 1.27.3. Runtime Go dependency: `github.com/coder/websocket v1.8.17` only. Build tools: esbuild v0.28.2, stdlib-only icon generator and dev supervisor. E2E: @playwright/test 1.66.1.

## Layout
`cmd/p2ptransfer` entrypoint · `assets/` brand source artwork · `assets*.go` release/dev embedded frontend selector · `internal/{approute,config,signaling,stats,webapp,devserver,protocoltest,stun}` · `web/` frontend source (`src/{core,protocol,net,strip,workers,app,i18n,bg,pwa,preview,staging}`, HTML including `app.html` and `preview.html`, `site.webmanifest`, generated `static/pwa/` icons, `tests/`) · `tools/minify` asset builder · `tools/icons` icon generator · `tools/dev` hot-reload supervisor · `tools/release` GitHub release/GHCR helper · `docker/` Dockerfiles, ignores and Compose example · `.github/workflows/release.yml` version-triggered release worker · `VERSION` release/image version source · `dist/` generated release+dev output (ignored) · `e2e/` Playwright tests · `docs/` normative docs (`protocol.md`, `threat-model.md`, `metadata-stripping.md`, `copy-style.md`, `releasing.md`).
