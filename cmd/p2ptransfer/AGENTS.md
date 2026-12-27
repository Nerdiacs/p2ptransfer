# cmd/p2ptransfer
Process entrypoint only (`main.go`).
- Loads `config.LoadFromEnv`, opens the aggregate stats store (`stats.Open(cfg.StatsFile)`, warning and continuing with stats disabled if unavailable/malformed), starts `signaling.NewHub(cfg, store)`, builds `webapp.New`, serves HTTP or TLS with sane timeouts, handles SIGINT/SIGTERM, closes hub.
- Wraps the app handler with `devserver.Wrap`: unchanged in release builds, automatic browser reload in `-tags dev` builds only (see `internal/devserver`).
- `version` is set by `-ldflags "-X main.version=…"`; logs must never include secrets, room IDs, keys, IPs, or payloads.
- TLS cert/key must be configured together; without TLS warn that a TLS terminator is required. Do not add request logging of `/receive/...`.
- Update this file when startup, shutdown, flags, or log fields change. Run `go test ./...` and build the binary.
