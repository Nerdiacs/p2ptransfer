# web (embedded frontend)
Source + built assets embedded by Go (`embed.go`: `//go:embed all:dist`).
- `index.html` (landing) and `app.html` (host `/send` + guest `/t/<room>`) contain `{{CSS}}`/`{{JS}}` placeholders and English fallback text with `data-i18n` keys; no inline scripts/styles or external URLs. `tools/minify` rewrites placeholders into hashed asset URLs, minifies HTML whitespace/comments, and outputs `dist/{index.html,app.html,manifest.json,assets/*}`.
- `dist/` is generated + checked in (minified, hashed, no source maps) so `go build`/tests work without Node. Never edit by hand; rebuild with the Docker build or `cd tools/minify && go run . -web ../../web -out ../../web/dist`.
- `src/` has zero runtime packages. Feature areas have their own `AGENTS.md`: `core`, `protocol`, `net`, `strip`, `workers`, `app`, `i18n`, `bg`. Entrypoints are `src/app.js` (host/guest UI) and `src/landing.js`.
- Single sources: `src/app.css` tokens/components; `src/i18n/{en,de}.js`; `src/core/frames.js` sizes/constants; `src/strip/report.js` categories; `src/app/config.js` browser config.
- CSP/Trusted Types: no innerHTML; DOM only via `app/dom.js`; the only Trusted Types policy is `p2pft-worker` created in `app/host.js` for the bundled worker URL. No eval/remote fonts/requests.
- Tests live in `tests/` (Node built-in runner), fixtures in `tests/fixtures.mjs`, fixed vectors in `tests/vectors/`. `tests/` has its own guide.
- Update this guide and the relevant subfolder guide for any UI/build asset change; run JS tests and `make e2e` for behavior changes.
