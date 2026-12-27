# internal/config

Single source of runtime configuration (`Config`, `ICEServer`, `LoadFromEnv`, `ValidateSTUNURL`).

- All settings come from `P2PTRANSFER_*` env vars; defaults are safe for local use. `P2PTRANSFER_STATS_FILE` is the single aggregate completed-transfer counter path (default `<temp>/p2ptransfer-stats`; explicit empty disables; `internal/stats` validates/creates it atomically). Durations are positive Go durations. `MaxClientsPerRoom = 20` is a fixed source-of-truth constant exposed through `/api/config`; there is no room TTL (rooms live while the host socket is attached). `PendingTTL` bounds pending approval; `SessionTTL` bounds guest resume tickets only. Public origins must be exact `http(s)://host[:port]` with no path/query/fragment/userinfo.
- `P2PTRANSFER_SESSION_SECRET` is 32 bytes unpadded base64url; if absent a random secret is generated per start (`SecretFromEnv=false`).
- `P2PTRANSFER_STUN_URL` is the only ICE setting. Empty disables built-in STUN. A non-empty value must be one lowercase `stun:` URI (DNS name, IPv4 or bracketed IPv6, optional port 1-65535, no credentials/path/query/fragment, <=512 chars); `stuns:` and TURN URLs are rejected. `STUNListenAddr` is the fixed internal UDP bind (`:3478`). `Config.ICEServers()` yields either no ICE servers or exactly that one URL, without credentials.
- Never log or expose `SessionSecret`; `webapp` exposes only non-secret config via `/api/config`.
- `P2PTRANSFER_PADDING_MODE` accepts `disabled`, `balanced` (default) or `strong`; anything else fails startup. The value is exposed through `/api/config`, not user-selectable.
- Tests in `config_test.go` cover defaults, normalization, invalid inputs and STUN URL validation. Update this file for new env vars/validation; run `go test ./internal/config`.
