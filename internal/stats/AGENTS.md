# internal/stats

Single aggregate completed-transfer counter persisted to an optional file.

- Synchronization: signaling increments only after the host reports `complete` for an accepted guest session; the relay marks each session counted so retries, resumes and duplicates never increment again. Live active-session counts come from hub state and are never persisted.
- File contract: `stats.Open(P2PTRANSFER_STATS_FILE)`; default config path is `<temp>/p2ptransfer-stats`, explicit empty returns a nil disabled store without I/O. File contains one canonical decimal uint64 plus newline, mode `0600`, bounded to 21 bytes. No identifiers, timestamps, file counts/names or event history. Missing file starts at `0`; malformed/out-of-range/unreadable existing files return an error without modifying them, and `main` logs a warning and continues with stats disabled.
- Writes use a same-directory temp file, chmod `0600`, file fsync, close, atomic rename, then best-effort directory fsync. `Increment()` saturates at `math.MaxUint64` and never wraps; in-memory value advances only after persistence succeeds. Write errors return to caller and never reject a transfer or log the count.
- `Open` rejects a symlink or non-regular stats path before reading; writes still use a same-directory temp file and atomic rename.
- `Value()` is nil-safe and concurrently readable; `Hub.StatsEnabled()` is the single runtime enablement check for `/api/config` and `/api/stats`. `go test -race ./internal/stats` covers parsing, persistence across reopen, atomic mode, saturation, malformed files, symlink rejection and concurrent increments. Update this guide for file format/persistence/API changes.
