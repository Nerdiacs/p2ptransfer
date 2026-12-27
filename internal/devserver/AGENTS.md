# internal/devserver

Development-only HTTP wrapper for automatic browser reload. Nothing here is active in production builds.

- `dev.go` (`//go:build dev`) wraps the app handler: injects one external same-origin reload script (with the current build in a `data-build` attribute) before `</body>` on `/`, `/send` and valid `/receive/<segment>` HTML responses, using `internal/approute`; serves that script; exposes `GET /__p2ptransfer_dev/version` from `P2PTRANSFER_DEV_BUILD`.
- `stub.go` (`//go:build !dev`) makes `Wrap` return the handler unchanged. Production binaries compile only the stub.
- The reload script starts from the injected build value, polls the version endpoint with `fetch`, ignores transient restart errors and reloads only when the version changes. No inline script, HTML injection sink, eval or third-party origin; all app security headers/CSP remain unchanged. Endpoints return no application/user data and stay absent from production.
- Tests: `go test -tags dev ./internal/devserver` plus normal `go test ./internal/devserver` for the stub.
