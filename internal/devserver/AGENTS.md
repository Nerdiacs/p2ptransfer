# internal/devserver
Development-only HTTP wrapper for automatic browser reload. Nothing in this package is active in production builds.
- `dev.go` (`//go:build dev`) wraps the application handler: injects one external same-origin reload script (with the current build in a `data-build` attribute) before `</body>` on `/`, `/send` and valid `/receive/<segment>` HTML responses, using the shared matcher in `internal/approute`, serves that script, and exposes `GET /__p2ptransfer_dev/version` from `P2PTRANSFER_DEV_BUILD`.
- `stub.go` (`//go:build !dev`) makes `Wrap` return the handler unchanged. Production binaries compile only the stub.
- The reload script starts from the injected build value, polls the version endpoint with `fetch`, ignores transient restart errors, and reloads only when the version changes. It uses no inline script, HTML injection sink, eval or third-party origin; all app security headers and the CSP remain unchanged. The reload endpoints are dev-only and return no application or user data.
- Keep endpoints absent from production and never weaken the app CSP. Tests: `go test -tags dev ./internal/devserver` (plus normal `go test ./internal/devserver` for the stub).
