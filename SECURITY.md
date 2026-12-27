# Security policy and mandatory engineering controls

Read `docs/threat-model.md` and `docs/protocol.md` before changing protocol, cryptography, metadata stripping, or relay behavior. This file is mandatory for every contributor and AI agent.

## Reporting

Report vulnerabilities privately to the deployment operator and, for the source project, through a private security advisory on the repository. Do not attach real user files, keys, tickets, or personal data. Include the affected version/commit, reproduction steps, and impact.

## Non-negotiable invariants

| ID | Rule |
|---|---|
| SEC-01 | The relay MUST remain content-blind. Never add an endpoint, log line, queue, or metric that carries file bytes, manifest, filename, hash, key, SAS, SDP/ICE content to logs, tickets, cookies, or storage. Only signaling metadata listed in `docs/protocol.md` may exist in memory, plus the single aggregate completed-transfer counter: one decimal integer with no identifiers, timestamps, or file facts, stored atomically via `P2PFT_STATS_FILE` (defaults to `<temp>/p2pft-stats`; explicit empty disables). The live active-session count is derived from existing in-memory hub state and never persisted. The host reports completion only after the authenticated protocol session finishes all files; the relay increments at most once per accepted session and never knows file names, counts, sizes, or bytes. |
| SEC-02 | Private keys, shared secrets, derived raw key bytes, and verification codes MUST NOT be persisted, logged, put in URLs, or sent over the relay. Private ECDH keys are generated non-extractable; raw derived bytes are zeroized after import where the API allows. |
| SEC-03 | File content and manifests MUST only cross the WebRTC DataChannel inside authenticated AES-256-GCM frames with a unique `(key, nonce)`. Never rely on DTLS or TLS alone. Never reuse a nonce; data keys are scoped by `(fileId, epoch)` and control keys by `(transportId, direction)`. |
| SEC-04 | Every transport MUST authenticate with the transcript-bound HMAC tokens before any manifest/control/data is accepted. Host and guest SAS MUST be derived from both public keys and the room/transcript. The host must explicitly accept the pending guest; the guest must explicitly accept the manifest. No auto-accept of guests or files. |
| SEC-05 | One room = one host ephemeral key and one live host WebSocket. A room holds at most 20 total pending+accepted client slots. Each accepted client derives an independent transcript, keys and SAS from its own guest key; client sessions never share transport/file keys. Reject, pending timeout or pending guest disconnect frees only that pending slot. The link stays active while the host socket is attached. Host close, page close, or socket disconnect MUST immediately delete the room, every slot/session, and close all guest sockets; guest tickets never recreate state. Never reuse a guest connection key or a host key after the room is closed. |
| SEC-06 | Reject malformed, unknown, oversized, out-of-order, wrong-role, wrong-direction, wrong-file, wrong-epoch, or replayed frames with a protocol error. On auth/protocol/integrity failure, close and do not offer a partial file. Bounds: ≤32 files, ≤32-byte roots, canonical names ≤200 UTF-8 bytes, control JSON ≤65,532 bytes, fixed 16,384-byte data frames, 64-record window, ACK every 8, receiver decoy bound. |
| SEC-07 | Hand-written parsers are allowlists. Metadata stripping is a per-file boolean (locked on acceptance) shown only for content-detected supported formats. It fails closed for malformed supported files and unsupported layouts; unknown/mixed containers are dropped when stripping is active. Never silently mark an unsupported or malformed file as sanitized. Never modify the source File. |
| SEC-08 | All untrusted text is rendered with `textContent`/DOM creation. Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, dynamic `import()`, `setTimeout(string)`, or remote code. Keep CSP `default-src 'none'` self-only and `require-trusted-types-for 'script'`; the only Trusted Types policy is `p2pft-worker`, which accepts exactly the bundled worker URL. |
| SEC-09 | No third-party network requests, fonts, CDNs, analytics, cookies, or trackers. `localStorage` is only for the language choice. Do not weaken CSP, `Referrer-Policy: no-referrer`, `Connect-SRC`, Permissions-Policy, `X-Content-Type-Options`, frame denial, COOP/CORP, or `Cache-Control` headers. HSTS only on TLS. |
| SEC-10 | WebSocket signaling requires exact Origin validation (configured `P2PFT_PUBLIC_ORIGINS` or same Host), strict JSON with no unknown fields, inbound/read limits, signal relay only after session acceptance, and per-IP rate limits. Honor `X-Forwarded-For` only when `P2PFT_TRUST_PROXY=true`. Rate limiting and room/session state stay bounded and are cleaned up. |
| SEC-11 | Guest resume tickets are HMAC-SHA256 over canonical payloads, guest-bound, expiry-checked, and never grant file access. A ticket is valid only while the corresponding accepted slot and its host room still exist; packets must never recreate room or session routing after a relay restart or host close. Keep the session secret out of URLs/logs/images; require ≥32 random bytes. There are no host tickets: the live host WebSocket owns the room. Active direct transfers must not depend on relay availability. |
| SEC-12 | Signaling is untrusted. Never act on SDP/ICE fields without validating types/lengths and only after host acceptance; malformed candidate objects are ignored; failed signaling negotiation retries with a new transportId. A signaling peer cannot force application-layer state without valid E2EE auth. |
| SEC-13 | Downloads use the canonical sanitized filename, `application/octet-stream`, and `<a download>`; never preview or navigate to content in the origin. Do not expose unsanitized names in UI or logs. |
| SEC-14 | Logging is metadata-minimal: no room/session/client IDs, public keys, tickets, SAS, IPs, SDP/ICE, filenames, file counts/client counts, aggregate transfer/live-session counts, or payloads. Access logging must stay disabled/redacted by default. No secrets in errors shown to users beyond bounded protocol error codes. |
| SEC-15 | Cryptographic/protocol changes require new test vectors, independent Go standard-library verification, negative tests for tamper/replay/wrong role/wrong key, and updates to `docs/protocol.md`. Do not change suites without a protocol version bump. |
| SEC-16 | Any change to a feature folder MUST update its `AGENTS.md` in the same change. New feature/source folders MUST add an `AGENTS.md`; `make check-docs` enforces presence for the tracked folders. |
| SEC-17 | Dependencies: runtime Go may use only the pinned `github.com/coder/websocket` (or an equally minimal, actively maintained replacement after review). Frontend has no runtime packages. Build/test tools stay in separate modules/images. Pin versions/checksums and prefer the latest stable release of actively maintained projects. Review before upgrading. |
| SEC-18 | Tests must include: crypto vector cross-check; tampered signaling SAS mismatch/auth failure; no secrets in relay WebSocket transcripts; filename/path attacks; fail-closed metadata behavior; pause/resume and transport re-keying; download byte integrity; headers/CSP/Origin checks. Never ship test hooks in the production bundle. |

## Required checks before merge

1. `make test` (or direct `go test -race ./...`, `node --test web/tests/*.test.mjs` when Docker is unavailable).
2. `make e2e` (browser tests in Docker) or `cd e2e && npx playwright test` locally.
3. `make check-docs`.
4. Manual review against the table above; regenerate `web/tests/vectors/protocol-vectors.json` only via `web/tests/generate-vectors.mjs` and update both JS and Go tests.

## Known residual risks accepted by this project

- The web origin serves the application code; a malicious code publisher can compromise endpoints (see threat model). Operators must publish reproducible builds/digests and disclose this.
- No Tor/anonymity protection; P2P reveals IPs. WebRTC must not be advertised as Tor-safe.
- No post-quantum confidentiality.
- Large files depend on browser memory/storage; reloading loses keys and resume.
- Supported image, audio and media metadata is inspected locally (JPEG/PNG/WebP/GIF/TIFF/DNG/HEIF/AVIF, MP3/WAV/AIFF/FLAC/OGG/MP4/M4A/Matroska/WebM/AVI). Unsupported or unrecognized layouts require explicit host confirmation or fail closed; files over 256 MiB are not inspected.
- Relay availability and traffic analysis are not protected. A malicious relay can drop/deny service.
