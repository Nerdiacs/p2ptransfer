# web/src/net
`signaling.js`: tiny WebSocket JSON transport (`RelaySocket`) used by host/guest controllers. `retry.js`: pure host relay-recovery policy (attempt timeout, exponential delay, bounded jitter, cap).
- Same-origin `/ws` URL derived from `location` (`wss` on HTTPS). No application reconnect/backoff here - controllers own initial create/join, host room re-registration and guest ticket-based resume. Host retry timing comes only from `retry.js`.
- `connect()` guards against duplicate sockets; `onmessage` parses JSON and forwards only objects with string `type`; `send(obj)` returns false unless OPEN; `close()` is intentional and suppresses `onClose`.
- All relay data is untrusted; never log frames. No auth tokens except ticket sent in `resume`; never put tickets/keys in URLs.
- Update this guide if transport behavior changes; protocol messages are documented in `docs/protocol.md`.
