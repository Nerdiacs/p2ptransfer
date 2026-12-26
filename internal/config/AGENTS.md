# internal/config
Single source of runtime configuration (`Config`, `ICEServer`, `LoadFromEnv`, `ValidateICEServers`).
- All settings come from `P2PFT_*` env vars; defaults are safe for local use. Durations are positive Go durations. Public origins must be exact `http(s)://host[:port]` with no path/query/fragment/userinfo.
- `P2PFT_SESSION_SECRET` is 32 bytes unpadded base64url; if absent a random secret is generated per start (`SecretFromEnv=false`).
- ICE server URLs are limited to `stun:`, `stuns:`, `turn:`, `turns:` and ≤8 entries per server; usernames/credentials ≤512 chars. Empty ICE is valid. Optional coturn REST auth: `P2PFT_TURN_URLS` (comma-separated `turn:`/`turns:`, ≤512 chars each) and `P2PFT_TURN_SECRET` (16–512 chars) must be set together; `P2PFT_TURN_TTL` positive and ≤24h (default 1h). `webapp` uses these to mint short-lived credentials; never expose the secret.
- Never log or expose `SessionSecret`; `webapp` exposes only non-secret config via `/api/config`.
- Tests are in `config_test.go` (defaults, normalization, every invalid input class, ICE bounds). Update this file for new env vars/validation. Run `go test ./internal/config`.
