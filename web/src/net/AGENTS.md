# web/src/net
`signaling.js`: tiny WebSocket JSON transport (`RelaySocket`) used by host/guest controllers.
- Same-origin `/ws` URL derived from `location` (`wss` on HTTPS). No application reconnect/backoff here — controllers own initial create/join and ticket-based resume.
- `connect()` guards against duplicate sockets; `onmessage` parses JSON and forwards only objects with string `type`; `send(obj)` returns false unless OPEN; `close()` is intentional and suppresses `onClose`.
- All relay data is untrusted; never log frames. No auth tokens except ticket sent in `resume`; never put tickets/keys in URLs.
- Update this guide if transport behavior changes; protocol messages are documented in `docs/protocol.md`.
