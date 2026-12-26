# internal/signaling
Blind in-memory rendezvous/signaling relay. No files, no persistence, no payload logs.
- `hub.go`: `Hub`, `HandleWS`, `readLoop` dispatch, rooms (`waiting`→`pending`), sealed `session`s, cleanup ticker (200 ms), rate limiters, stateless resume, Origin gate, `X-Forwarded-For` only with `TrustProxy`. Mutex protects rooms/sessions/clients and every `client` role/room/sess field.
- `client.go`: per-connection writer goroutine, bounded 64-message queue, 10 s write timeout, 25 s ping, final JSON frame via `sendAndClose`, `shutdown`/`closeOnce`, read limit 70 KiB. Never write to `ws` from reader/hub directly; enqueue only.
- `ticket.go`: HMAC-SHA256 tickets `body.sig` with `{sid,role,exp}`, canonical base64url payload; role `h`/`g`; expiry in Unix seconds; session expiry rounds up at issuance.
- Lifecycle: one pending guest; accept seals/deletes room and creates tickets; reject/timeout/guest-leave/expiry notify via final `closed{reason}`; pending guest leaving notifies host `guest_left`; host leaving notifies guest `host_left`; sealed sessions survive disconnects; both offline removes routing (ticket recreates); same-role resume replaces old socket (`replaced`, no JSON final).
- Protocol constants (rate limits, sizes, reasons) mirror `docs/protocol.md`. Signal messages are relayed only for bound session clients, non-empty ≤64 KiB; unknown fields are rejected (`DisallowUnknownFields`).
- Update this file + protocol doc + tests for any message/state/TTL change. Tests: `go test -race ./internal/signaling`.
