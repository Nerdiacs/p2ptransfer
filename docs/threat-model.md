# Threat model and honest limits

This document is normative for security reviews. `SECURITY.md` lists the concrete engineering rules that implement it.

## Assets

1. File bytes, filenames, file sizes, hashes, MIME/format facts, and metadata removed/preserved.
2. Session keys, ephemeral private keys, the shared secret, and the verification code.
3. The user's IP address and network metadata.
4. Integrity and availability of the honest endpoint's session state.
5. Locally staged plaintext copies of received files in browser profile storage for the tab session, plus preview copies in browser decoder memory.

## Trust boundaries

| Component | Trust | Can observe | Cannot observe (if honest) |
|---|---|---|---|
| Host browser | Trusted endpoint | Files, keys, guest IP (P2P), all local state | - |
| Guest browser | Trusted endpoint | Received files after auth, keys, host IP (P2P) | - |
| Go relay | **Untrusted for content** | IPs, room ID, guest public key, SDP/ICE, timing, sizes of control frames, ticket, connection presence; with stats enabled, one completion report per accepted session and aggregate live/completed counters | Host public key (URL fragment), shared secret, verification code, manifest, filenames, file bytes, hashes, decryption keys, file counts |
| STUN server | Untrusted | Requester public IP/port and timing | File content/keys |
| TURN server (optional) | Untrusted, sees traffic volume | IPs, timing, encrypted DTLS/app-layer frames (all data records are fixed size; padding/noise encrypted) | Plaintext, manifest, keys |
| Network observer | Untrusted | Encrypted WebSocket and WebRTC traffic, traffic volumes/timing | Payload content; exact size is obscured within padding bounds |
| Malicious link holder / pending client | Untrusted until verified | The link (room ID + host public key) and their own keys; must be accepted by host | Files until accepted and authenticated; other clients' identities or sessions |
| Malicious accepted client | Trusted to receive the manifest/files the host chose to send | Data host sends to that client | Other clients' sessions/keys; cannot send data frames to host |
| Malicious signaling peer/server | Untrusted | Signaling channel; can drop, delay, replace, or replay signaling frames | E2EE content; substitution changes SAS and fails auth |

### Critical caveat: the server serves the JavaScript

End-to-end encryption runs in code delivered by the web origin. An attacker who can persistently modify the served HTML/JS (compromised server, CDN, DNS/TLS compromise, malicious operator) can steal files or keys before encryption. The architecture limits this with a small embedded codebase, no third-party scripts/fonts/CDNs, strict CSP/Trusted Types, reproducible builds, and no upload endpoint-but a browser application cannot cryptographically protect users from a malicious code publisher. High-assurance users should build from source and serve the audited static bundle themselves, or use a separately distributed native client. This is out of scope for the code-level controls and MUST be stated in operator documentation.

## Threats and mitigations

### T1. Relay reads files/names/metadata
- All file bytes, manifests, names, roots, sizes, and transfer control travel only inside AES-256-GCM frames on the browser-to-browser DataChannel.
- The relay route table has no upload/form/file endpoint. WebSocket signal data is capped at 64 KiB and only routed to the opposite role.
- Host public key stays in the URL fragment. Verification code is derived locally and never sent.
- The optional completion counter stores only one aggregate decimal uint64. The host reports `complete` for an accepted client only after `SecureSession` emits `complete` (all files verified and `file_done` acknowledged) and only when `/api/config` reports `stats:true`; there is no file count, name, size, hash, or per-file event in the report or the persisted file. With stats disabled no completion report is sent.
- E2E test captures all relay WebSocket frames and asserts absence of filename, metadata secrets, verification code, and public key.

### T2. Malicious relay substitutes keys or injects data
- The guest is pinned to `hostPub` from the URL fragment; the host explicitly compares a 56-bit SAS with the intended guest out of band.
- If the relay swaps `C_pub`, the host and guest derive different transcripts and SAS; auth tokens and control keys differ. Neither side accepts application data from the substituted peer. E2E test mutates `request.pub` and asserts mismatched SAS and an auth failure before any manifest is accepted.
- Every frame is AEAD-protected with AAD binding session transcript, role/direction, channel, file, epoch, counter, and type/length semantics. Wrong-direction keys, counter replays, edits, truncations, and old-transport replays fail.
- A malicious relay can still deny service (drop/block signaling), which is unavoidable without an anonymous independent channel.

### T3. Eavesdropper / traffic analysis
- Application-layer E2E sits above DTLS; TURN or a compromised relay cannot decrypt.
- Records are fixed 16 KiB; manifests/control are bucket-padded; random NOISE records and in-record random padding are indistinguishable from data without keys (all authenticated ciphertext).
- Padding mode adds a random percentage per attempt so repeated sends of the same file differ in wire size. Exact size is not revealed; however total volume is bounded by the extra cap and timing/throughput can still leak coarse information. Constant-rate shaping and cover traffic are out of scope.
- Filename lengths and file counts are hidden within encrypted control-frame buckets only up to bucket granularity (256/1024/4096/16384/65536 bytes). The bucket is visible to a network observer. Number of data records over time reveals approximate total volume and duration.

### T4. Unauthorized client / link leakage
- 128-bit room IDs limit guessing; uniform `unavailable` avoids room enumeration.
- Each join creates one pending client slot; the host approves every client separately. A room allows at most 20 pending+accepted slots, and a full room rejects joins with `room_full`.
- Reject, pending timeout, or pending client disconnect frees only that pending slot; the link remains usable while the host socket stays attached. Accepted slots can be removed individually and a removed ticket is invalid immediately.
- Each accepted client has its own ephemeral key and transcript, so its SAS, authentication tokens, transport keys and data keys are independent from every other client. Reusing the host room identity across clients does not share symmetric keys.
- A bearer link can be used by whoever obtains it. The host compares a distinct SAS for each client and MUST deny on mismatch. If the link itself is replaced in transit by an attacker who also controls the host-equivalent endpoint, no protocol can distinguish that without an authenticated out-of-band identity; out-of-band SAS comparison with the intended human is the mitigation.

### T5. Malicious or buggy peer sends arbitrary data
- **Guest→host:** guest may send only encrypted control frames after auth; binary data frames from guest are a protocol error. Control messages have strict schemas, state checks, and numeric bounds; host validates manifests it created, ACK ranges, file/epoch IDs, and resume state (bytes ≤ size, verified ⇒ full size). Host accepts at most one pending manifest update acknowledgement per client.
- **Host→guest:** guest accepts data only after host auth, accepted SAS by host (implicit in session start), manifest validation, and its own explicit acceptance of the initial manifest. Subsequent host list updates are accepted only as authenticated control frames with a strictly increasing revision, immutable metadata for surviving ids, preserved order, fresh appended ids never seen before, at most 32 active files and bounded state; any violation aborts the session. Added files are covered by the initial consent notice that the host may change the list during the session, and remain bounded by the same manifest limits and receiver memory/staging controls. The active file must be the next unverified manifest file; file/epoch/counter must match; DATA length ≤ max and total ≤ declared size; record counts are bounded; END requires exact size and Merkle root equals the authenticated manifest root. Files are never rendered in the hosting document; explicit preview is isolated as described in T11.
- Removing a file stops its runner, discards its partial staging and clears its manifest state; a verified removed file is released unless the guest already downloaded it, in which case only the local UI row/blob is retained without another download action. Stale ACKs during a manifest sync are ignored; invalid update transitions abort without sending or accepting partial files.
- Filenames in manifests must already equal the canonical sanitizer output (no traversal, controls, bidi/format chars, reserved Windows names, trailing dots/spaces; ≤200 UTF-8 bytes). Saving uses Blob/File data with the canonical filename and either a user-chosen File System Access destination or `<a download>`; no file content is navigated to.
- GCM failures, malformed frames, invalid JSON, wrong message shapes, replays, or impossible state abort the session; no partial file is offered.
- Memory: receiver appends authenticated plaintext to session staging, at most one file's bytes on disk in OPFS or in memory as a fallback, plus a 1 MiB Merkle leaf buffer. `append` completes before ACK and resume waits for in-flight writes, so reported committed bytes never exceed staged bytes. Sender reads in 8 MiB chunks and keeps at most 64 records (~1 MiB) in flight. Control messages are ≤64 KiB. Decoy counts are bounded by the 25% + 128 MiB cap and receiver record bound. Manifest ≤32 files. Metadata inspection is bounded separately in T8.
- Manifest updates are bounded by the same 32-file active cap and 64 KiB control-frame ceiling; each update performs one validation pass before allocating or discarding receiver state, at most one update is pending per session, and removed undownloaded files free their partial/verified staging rather than accumulating memory or disk. Repeated add/remove churn requires authenticated host frames and host/guest consent boundaries; the host remains able to choose what it sends within active limits, which is the same trust assumption as the initial accepted manifest.
- Known limit: a malicious authenticated host can still send up to the allowed decoy count; it cannot bypass record bounds or make the guest accept a file not matching the manifest. Host is the party choosing what to send.

### T6. Keys and nonce reuse
- Ephemeral P-256 private keys are non-extractable and never persisted. Raw shared secret is imported then zero-filled in a `finally`; derived raw key bytes are zero-filled after import where possible.
- Control keys include a fresh random `transportId` per transport; counters reset safely. Data keys include `(fileId, epoch)`; file ids are monotonic 32-bit values never reused within a room, including after a file is removed, and epoch increments on every resume/pause or manifest update for surviving unverified files; GCM nonces are `0^32 || counter u64` and counters monotonic from 0.
- Receiver never decrypts data frames for unexpected file/epoch, so the sender's key-use invariant is matched. Counter exhaustion (u64) is unreachable; epoch overflow is rejected.
- JavaScript cannot guarantee memory wiping after GC or protect against a compromised browser/OS; keys are dropped by reference and are non-extractable.

### T7. Signaling abuse and resource exhaustion
- Origin allowlist (exact configured origins or same Host); WebSocket read limit 70 KiB; strict JSON with no unknown fields; per-IP token buckets for room creation and join; global room/connection caps; one room/role binding per connection; bounded outbound queues (slow clients disconnected); 25 s pings; pending-client TTL; unbound connections expire after 20 s; signals only relayed within an accepted client session and ≤64 KiB.
- A room accepts at most 20 pending+accepted slots so a shared link cannot allocate unbounded clients; pending requests time out and host-removed slots free capacity.
- Guest tickets are HMAC-SHA256 signed, guest-bound, lifetime-bounded by `SESSION_TTL`, and only authorize signaling resume for an accepted slot while the host room is live. Malformed/expired/tampered/removed tickets close the socket with `invalid_ticket`.
- Host room state has no time expiry: it is deleted on explicit host close, host WebSocket disconnect, or process shutdown. Room/session/slot maps are bounded by `MaxRooms`, `MaxConnections` and the per-room slot cap.
- No message is logged with identifiers or payload. Rate limits per IP require trusting `X-Forwarded-For` only when explicitly configured (`P2PTRANSFER_TRUST_PROXY=true`); misconfiguration can let clients spoof IPs, so the default ignores that header.
- The relay does not queue signals. A peer that is offline causes `peer_offline`; clients regenerate offers when presence returns.

### T8. Metadata leakage from sent files
- Supported formats (JPEG, PNG, WebP, GIF, TIFF/DNG, HEIF/AVIF, MP3, WAV/RF64, AIFF, FLAC, OGG, MP4/M4A, Matroska/WebM, AVI) are parsed in a worker with strict structural validation and per-parser bounds. The per-file boolean strip policy defaults to on; a true policy rebuilds containers from an allowlist so all recognized descriptive metadata is removed rather than orphaned, and unknown/unclassifiable blocks are dropped. ICC/color profiles, EXIF orientation/render settings, codec/stream structures and other display/decode-critical data are retained.
- Malformed or unsupported layouts fail closed (no sanitized output, host UI error). The host can explicitly disable stripping for that file to send the original, or deny it. Unsupported content and files over 256 MiB are not inspected, show no stripping toggle, and require explicit acknowledgement before a link is offered; the UI says they are sent unchanged. The worker cannot claim "clean" for formats or layouts it does not parse safely.
- The metadata choice is locked when a file is accepted; `Accept all` does not acknowledge unsupported or oversized files. Source files are never modified; sanitized copies are separate Blobs. See `docs/metadata-stripping.md` for exact per-format behavior and limits.

### T9. Web platform issues
- CSP: `default-src 'none'`, self-only scripts/styles/workers/connect/images/manifests, `frame-src 'self'` for the isolated preview runner, no inline code, `require-trusted-types-for 'script'`, narrow `p2ptransfer-worker` Trusted Types policy for the worker URL. DOM rendering uses `textContent` and `createElement`; no HTML injection sinks.
- No cookies, analytics, external fonts, CDNs, or third-party requests. Persistent `localStorage` holds only the language choice. The preview runner has a separate CSP allowing same-origin script/style plus blob image/media only, no network, and is framed with `sandbox="allow-scripts"` (no same-origin). The main app keeps `frame-ancestors 'none'` and `X-Frame-Options: DENY`; only `/preview` overrides those grants to this origin. Its two public hashed runner assets (script/style only) are served with CORP `cross-origin` so the opaque-origin sandbox can load them; no data or app asset response uses that override.
- Security headers include no-referrer, nosniff, frame denial, COOP/CORP, restrictive Permissions-Policy, no-store HTML/API, immutable hashed assets, HSTS only over TLS. Plain-HTTP LAN origins lack secure-context Web Crypto/storage and are unsupported for real use.

### T10. Aggregate usage counters
- The only persistent relay state is a single decimal integer in `P2PTRANSFER_STATS_FILE` with mode `0600`, written by atomic rename and fsynced. It contains no identifiers, timestamps, per-event records, or file facts. The path defaults to `<temp>/p2ptransfer-stats`; an explicit empty path disables stats and hides the landing display, and unavailable storage logs a warning and disables stats without stopping the relay.
- The relay counts at most once per accepted client session: duplicate `complete` reports, retries and guest resumes do not increment again. Pending, rejected, removed, or offline slots are never counted as completed. The live count is derived under the hub mutex from accepted slots with both host and guest sockets attached and is never persisted.
- Residual risks: a malicious or scripted host can inflate the public count by creating and completing sessions; the numbers are best-effort aggregate usage indicators, not unique people, proof of byte transfer, or billing data. Both counts are public, reveal coarse current load and completion timing, and may be scraped. Operators must protect/back up or intentionally reset the stats file; losing it resets the completed count to zero. The browser trusts its own `SecureSession` completion state before reporting, so a compromised web origin can lie, consistent with the server-serves-JavaScript caveat.
- Counters are never logged. Display formatting uses `Intl.NumberFormat` for the active locale (English comma grouping, German dot grouping); values travel as decimal strings and are parsed with `BigInt` to avoid JavaScript precision loss above `2^53 - 1`.

### T11. Local staging and media preview

- **Staging scope:** a receiving guest may store authenticated file bytes in a tab-session OPFS directory so large files need not fit in JavaScript memory. Directories use opaque random IDs; filenames, manifests, keys, SAS, tickets, and metadata indexes are never stored. A Web Lock marks each live session and prevents a later visit from deleting another tab's active directory. Normal session end closes and removes it; cleanup after a crash or abrupt process termination is best-effort and happens on a later visit. `navigator.storage.persist()` is not requested. No HTTP or service-worker URL exposes staged bytes to navigation.
- **Plaintext at rest:** staged content is plaintext while the tab session exists (and can remain until cleanup after a crash). Anyone with access to the browser profile or disk can read it, subject only to OS/profile encryption. Encrypting it at rest would prevent native seekable media decoding without a custom media pipeline. This is an accepted residual risk, not a claim of secure erasure. Unsaved staged files are discarded on leave/page teardown; partial or tampered files are never exposed.
- **Failures:** OPFS unavailability falls back to the prior in-memory Blob path. Once staging is initialized, quota, write, close, or size failures stop the transfer cleanly without ACK of the failed bytes; verified files in the same session remain savable and previewable. Save streams from the staged File when the File System Access API is available, otherwise hands a Blob/File URL to the browser download flow. A page cannot place files directly into the browser's Downloads manager or make a large copy instantaneous; the web copy still takes storage-bandwidth time.
- **Preview isolation:** only explicit user action opens the player. The application page never creates media elements for file bytes. A bundled `/preview` document runs in an iframe sandbox with `allow-scripts` but **without** `allow-same-origin`, under a separate blob-only image/media CSP with no network. Bytes cross a private MessagePort; filenames, keys, manifests, and SAS do not. The runner receives only allowlisted self-contained raster image/audio/video extensions, disables native controls, PiP, remote playback, tracks, and playlists, and never handles SVG, HTML, PDF, or XML. Opening is always paused; the iframe has delegated autoplay permission only so an explicit parent Play click (or carrying already-playing intent across deliberate previous/next navigation) can invoke `play()` across the opaque-origin boundary. Media content cannot invoke it. The parent controls playback and seeking. Allowlist classification is not a codec guarantee; decode failures keep the file Save-only.
- **Residual decoder risk:** browser image/audio/video decoders still process attacker-controlled bytes, and opaque-origin isolation does not sandbox native decoder bugs, GPU/driver bugs, or memory exhaustion. Malicious media can crash or exhaust the tab/browser. Previews are user-initiated, one file at a time, released on close, and never automatic; users should not preview media from untrusted senders on an unpatched browser. Sandboxed staging can also hit browser quota; no cross-session preview or save is offered.

## Non-goals / residual risks

- **No network anonymity.** P2P reveals IPs to the peer, relay, STUN, and optional TURN. **Tor is not supported:** Tor Browser cannot tunnel WebRTC UDP through Tor; enabling WebRTC can leak the real IP. A future Tor-safe mode would need an E2E-encrypted relay over WebSocket through an onion service (not P2P), with relay-visible traffic analysis.
- **No post-quantum confidentiality.** X25519/ML-KEM hybrids are not available in interoperable Web Crypto without extra JS libraries; P-256 ephemeral keys protect current sessions only. Persistent host-session links and forward secrecy limit exposure, but harvest-now/decrypt-later is not addressed.
- **Page reload loses the session and resume capability.** Both tabs must stay open; resume is in-memory only. Reloading the host closes the room and every client session.
- **Large files depend on browser storage, memory, and disk space.** OPFS staging avoids a single in-memory file copy on supported secure-context browsers, but quota/eviction/write failures and browser resource limits apply; unsupported browsers use the in-memory Blob path. Save from staging performs a local copy. Preview decodes media in the browser and inherits decoder/memory limits (T11). Tabs can be throttled/suspended in background; keep them visible.
- **No multi-file archive or folder support;** files are sequential top-level downloads. Multiple downloads may prompt the browser.
- **Automatic manifest additions use the initial consent and 32-file active cap.** A malicious authenticated host can still choose large added files or repeatedly add/remove valid entries, causing transfer work or storage use until the guest leaves or browser storage fails; removed files that were not downloaded are released immediately.
- **Multiple clients share one link while the host is active.** Up to 20 clients can receive files concurrently; the host must approve each one and sees each client's IP through its P2P connection. Clients do not learn other clients' identities from the relay, but each client downloads a full independent encrypted copy. Closing the host page ends the link and all sessions.
- **Compromised endpoints, browser 0-days, malicious extensions, and a malicious code publisher** are out of scope cryptographically.
- **The relay can deny service, correlate connections, and observe signaling metadata.** It cannot read content if endpoints and served code are honest. With stats enabled it also sees coarse aggregate completion timing and current live-session counts; the counts are not unique users and can be inflated.
- **ICE/TURN availability:** without a configured STUN/TURN service, only LAN/localhost candidates may connect. Operators choosing third-party STUN/TURN reveal user IPs to those parties.
