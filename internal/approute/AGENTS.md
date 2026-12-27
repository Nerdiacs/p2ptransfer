# internal/approute
Shared HTTP path helper for the `/receive/<room>` app route.
- `ReceivePrefix` and `ReceiverRoom` are the single Go source for receiver path matching, used by `internal/webapp` and `internal/devserver`; do not duplicate the segment rules.
- A room path is one non-empty segment of at most 64 bytes. The client still validates the room and key format locally.
- Tests: `go test ./internal/approute`.
