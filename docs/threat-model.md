# Threat model and honest limits

Normative for security reviews. `SECURITY.md` holds the concrete engineering controls; `docs/protocol.md` holds exact protocol, message and bound definitions.

## Assets

1. File bytes, filenames, sizes, hashes, MIME/format facts and removed/retained metadata.
2. Session keys, ephemeral private keys, shared secret and verification code.
3. User IP address and network metadata.
4. Integrity/availability of honest endpoint session state.
5. Tab-session staged plaintext copies and preview decoder memory.

## Trust boundaries

| Component | Trust | Can observe | Cannot observe (if honest) |
|---|---|---|---|
| Host browser | Trusted endpoint | Files, keys, guest IP (P2P), local state | - |
| Guest browser | Trusted endpoint | Received files after auth, keys, host IP (P2P) | - |
| Go relay | **Untrusted for content** | IPs, room id, guest public key, SDP/ICE, timing, control-frame sizes, ticket, presence; with stats, one completion report per accepted session and aggregate counters | Host public key (fragment), shared secret, SAS, manifest, filenames, bytes, hashes, keys, file counts |
| Built-in STUN (optional) | Untrusted | Requester IP/port and timing | File data/keys, relayed traffic (not implemented) |
| Network observer | Untrusted | Encrypted WebSocket/WebRTC traffic, volumes/timing | Payload content; exact size obscured within padding bounds |
| Malicious link holder / pending client | Untrusted until verified | Link, own keys; must be accepted | Files until accepted/authenticated, other clients' sessions |
| Malicious accepted client | Trusted for chosen files | Data host sends to that client | Other clients' sessions/keys; cannot send data frames |
| Malicious signaling peer/server | Untrusted | Signaling channel; can drop/delay/replace/replay frames | E2EE content; substitution changes SAS and fails auth |

### Critical caveat: the server serves the JavaScript

E2EE runs in code delivered by the web origin. An attacker who persistently modifies served HTML/JS (compromised server/CDN, DNS/TLS compromise, malicious operator) can steal files/keys before encryption. Small embedded code, no third-party scripts/fonts/CDNs, strict CSP/Trusted Types, reproducible builds and no upload endpoint reduce exposure, but a browser app cannot cryptographically protect against a malicious code publisher. High-assurance users should build from source and serve the audited bundle themselves or use a separately distributed native client. This is outside code-level controls and MUST be stated in operator docs.

## Threats and mitigations

### T1. Relay reads files/names/metadata

- Data, manifests and control travel only inside AES-256-GCM DataChannel frames; relay has no upload/file endpoint; signal data is capped at 64 KiB and routed only to the opposite role; host public key stays in the URL fragment and SAS stays local.
- Only one aggregate decimal uint64 persists (see T10). Completion reports occur only after authenticated session completion with >=1 verified file and stats enabled, carry no file facts, and are omitted when stats are disabled.
- E2E tests capture relay frames and assert absence of filenames, metadata secrets, SAS and host key. Controls: SEC-01, SEC-03, SEC-14.

### T2. Malicious relay substitutes keys or injects data

- Guest pins `hostPub` from the fragment; host compares a 56-bit SAS out of band. Substitution changes transcript/SAS/auth keys, so auth fails before manifests/data. E2E mutates `request.pub` and asserts mismatched SAS/auth failure.
- AEAD AAD binds transcript, role/direction, channel, file, epoch, counter and length semantics; replays/wrong-direction/tampered/old-transport frames fail. A malicious relay can still deny service (unavoidable without an anonymous independent channel). Controls: SEC-02...SEC-04, SEC-12.

### T3. Eavesdropper / traffic analysis

- App-layer E2E sits above DTLS on direct WebRTC with no TURN relay, so file data never traverses a server. Fixed 16 KiB records, bucket-padded controls, random NOISE and in-record padding are all authenticated ciphertext.
- Padding mode changes wire size per attempt, but timing/throughput and bucket/record counts still leak coarse volume/duration; constant-rate shaping and cover traffic are out of scope. Controls: SEC-03, SEC-06.

### T4. Unauthorized client / link leakage

- 128-bit room ids and uniform `unavailable` limit enumeration; <=20 pending+accepted slots with individual removal; tickets invalidate on removal. Pending deny/timeout/disconnect frees only that request. Accepted-session recovery has one shared 60 s window (no reset by signaling resume); host expiry removes the slot/ticket and closes the guest, while the guest enforces the same local deadline. A healthy direct session is not torn down by signaling loss.
- Each client gets an independent ephemeral key/transcript/SAS/keys. Bearer links work for holders; host compares each client SAS and MUST deny mismatch. Sessions start only after local Accept; forged relay `accepted` for pending slots is ignored. Replacing the link with an attacker-controlled host-equivalent peer can only be detected by out-of-band SAS comparison. Controls: SEC-04, SEC-05, SEC-11.

### T5. Malicious or buggy peer sends arbitrary data

- Guest->host: encrypted controls only after auth; binary data frames are errors; strict schemas/state/numeric bounds; host validates ACKs, file/epoch ids and resume state; <=1 pending update acknowledgement.
- Host->guest: requires host auth, SAS acceptance, manifest validation and explicit pre-join acknowledgement authorising initial acceptance (including an empty list, which waits and cannot complete until a file verifies). Updates require authenticated controls with increasing revision, immutable surviving metadata, preserved order, fresh appended ids, <=32 files and bounded state; violations abort. Active file must be the next unverified file with matching id/epoch/counter/size; END requires exact size and authenticated Merkle root. File bytes never render in the host document (preview per T11).
- Removal stops runners and discards partial staging; verified removed files release unless locally downloaded (retained UI row/blob with download disabled). Names must equal canonical sanitizer output; saving never navigates to content. Any GCM/JSON/shape/replay/state failure aborts without partial files. Staging flushes before ACK, resume waits for writes, and all memory/control/decoy/update/signaling bounds are normative in `docs/protocol.md` and `web/src/core/limits.js`; violations terminate that client session.
- Known limit: an authenticated malicious host can send up to allowed cumulative decoys but cannot bypass record bounds or alter manifest-authenticated files. Controls: SEC-03, SEC-06, SEC-13.

### T6. Keys and nonce reuse

- Ephemeral P-256 private keys are non-extractable and never persisted; raw shared/derived bytes are zero-filled where possible. Control keys include random `transportId`; data keys include `(fileId, epoch)` with monotonic never-reused ids and epoch increments on resume/pause/update. Nonces are `0^32 || counter u64` monotonic from 0; unexpected file/epoch and epoch overflow are rejected.
- JavaScript cannot guarantee memory wiping after GC or protect a compromised browser/OS; keys are dropped by reference and non-extractable. Controls: SEC-02, SEC-03.

### T7. Signaling abuse and resource exhaustion

- Relay enforces Origin allowlist, 70 KiB read limit, strict UTF-8 JSON with no unknown/duplicate/case-variant fields, per-IP token buckets, global/connection/room caps, bounded queues (slow clients closed), pings, pending/unbound TTLs, accepted-session-only signals <=64 KiB with byte budgets, pre-enqueue encoded-frame checks and non-fatal stale-host-command errors (`docs/protocol.md`). Counts are O(1); limiter sweeps are throttled outside hub mutex.
- Guest tickets are HMAC-SHA256 signed, guest-bound, expiry-bounded and require an accepted slot in a live host room; relay never queues signals. Rooms expire only on host close/disconnect/shutdown. No identifiers/payloads logged; `X-Forwarded-For` honored only with `P2PTRANSFER_TRUST_PROXY=true`; Go HTTP error logger disabled.
- STUN is UDP Binding-only with strict message/attribute bounds, XOR-MAPPED-ADDRESS plus bounded 420 error, per-source/global token buckets with bounded maps/throttled cleanup, no storage/logging and silent drop of malformed/rate-limited datagrams; it needs direct UDP reachability (cannot sit behind the HTTP/TLS proxy).
- Both sides advertise an inner signaling capability before negotiation; offers and answers require the matching marker, and a missing capability fails locally as a compatibility error rather than granting any trust. Direct connection retries alternate the WebRTC offerer only through a single-use host grant that expires after the bounded signaling budget. Unsolicited, replayed or forged guest offers are ignored, healthy authenticated transports are never replaced and only one attempt runs at a time. Controls: SEC-10, SEC-11, SEC-12, SEC-14, SEC-19.

### T8. Metadata leakage from sent files

- Supported formats (JPEG, PNG, WebP, GIF, TIFF/DNG, HEIF/AVIF, MP3, WAV/RF64, AIFF, FLAC, OGG, MP4/M4A, Matroska/WebM, AVI) parse in a worker with strict validation and parser count/byte-progress/work bounds (e.g. HEIF zero-width `iloc` fields fail closed). Strip defaults on and rebuilds allowlisted containers; display/decode-critical data is retained. Crashed workers are replaced.
- Malformed/unsupported layouts fail closed; host can explicitly disable stripping or deny. Unsupported files and files >256 MiB are uninspected, have no toggle and require explicit acknowledgement. Choices lock on acceptance; `Accept all` never acknowledges unsupported/oversized files; source files never change. Details: `docs/metadata-stripping.md`. Controls: SEC-07.

### T9. Web platform issues

- CSP `default-src 'none'`, self-only resources, `require-trusted-types-for 'script'`, only narrow `p2ptransfer-worker` policy; DOM uses `textContent`/`createElement`, no HTML injection sinks. No cookies/analytics/external fonts/CDNs/third-party requests; persistent storage is language only.
- Preview runner has separate blob-only image/media CSP, no network, framed `sandbox="allow-scripts"` without same-origin; only `/preview` overrides framing to this origin and its two hashed assets alone use CORP `cross-origin`. Headers: no-referrer, nosniff, COOP/CORP, restrictive Permissions-Policy, no-store HTML/API, immutable hashed assets, HSTS only on TLS. Plain-HTTP LAN origins lack secure-context Web Crypto/storage and are unsupported for real use.
- Connection diagnostics in the browser console use fixed allowlisted templates, the local host/guest page role, bounded counts by candidate type/address family, candidate-exchange send/receive/apply counters with fixed rejection reasons, per-attempt signaling boundary counts by fixed signal type, local drop reason and relay error code, retry decisions, failure categories and fixed failure-trigger codes. They never include addresses, ports, candidate lines, SDP, identifiers, secrets or file facts and never leave the page. Anyone with access to the browser console can see the local role, route families and failure details; this is local metadata, not a confidentiality boundary. Controls: SEC-08, SEC-09, SEC-13, SEC-14.

### T10. Aggregate usage counters

- Only persistent relay state is one decimal integer in `P2PTRANSFER_STATS_FILE` (mode `0600`, fsynced atomic rename), no identifiers/timestamps/events/file facts. Default `<temp>/p2ptransfer-stats`; explicit empty disables stats/landing display; unavailable storage warns and disables stats without stopping relay.
- Counted at most once per accepted session (duplicates/retries/resumes do not increment; pending/rejected/removed/empty-only/offline never count; removing unverified additions never completes). Live count derives from in-memory accepted slots with host+guest sockets and is never persisted.
- Residual: scripted hosts can inflate public counts; they are best-effort aggregate indicators, not unique users/bytes/billing; counts reveal coarse load/timing and may be scraped; operators protect/backup/reset the file (loss resets count). Browsers trust their own `SecureSession`, so compromised origins can lie (code-publisher caveat). Counts never log; display uses `Intl.NumberFormat`/`BigInt` from decimal strings. Controls: SEC-01, SEC-14.

### T11. Local staging and media preview

- **Staging scope:** guest may store authenticated bytes in a tab-session OPFS directory keyed by opaque random ids (no filenames/manifests/keys/SAS/tickets/metadata). Web Locks protect live sessions; OPFS requires Web Locks (unavailable/rejected falls back to bounded memory). Session end closes/removes it; crash cleanup is best-effort on a later visit. No persistence permission, no navigable HTTP/service-worker URL.
- **Plaintext at rest:** staged bytes are plaintext while the session exists (possibly after crash), readable with profile/disk access subject to OS/profile encryption. Encrypting at rest would break native seekable media decoding without a custom pipeline; accepted residual risk, not secure erasure. Partial/tampered files never expose.
- **Failures:** OPFS unavailable falls back to memory; initialized quota/write/close/size failures stop cleanly without ACKing failed bytes, keeping verified files usable. A row's Download click selects a File System Access destination where supported, transfers and verifies that file, then streams the verified File; without that picker the browser's native download needs the later manual Save gesture. Pages cannot write directly to Downloads or make large copies instant.
- **Preview isolation:** only explicit action opens the player; app page never creates media elements for bytes. `/preview` runs sandboxed without same-origin, separate blob-only CSP/no network; bytes cross a private MessagePort without filenames/keys/manifests/SAS. Allowlisted self-contained raster image/audio/video only; native controls/PiP/remote playback/tracks/playlists disabled; no SVG/HTML/PDF/XML. Opens paused; delegated autoplay only for explicit parent Play (or carrying intent across deliberate prev/next), never content-triggered; parent controls playback/seek. Audio may locally analyze via Web Audio and return only bounded normalized band levels; parent validates/scales decorative bars. Decode failures stay Save-only.
- **Residual decoder risk:** native decoders process attacker bytes; sandboxing does not contain decoder/GPU/driver bugs or memory exhaustion. Malicious media can crash/exhaust tabs. Previews are user-initiated, one at a time, released on close, never automatic; avoid untrusted media on unpatched browsers. Staged storage can hit quota; no cross-session preview/save. Controls: SEC-09, SEC-13.

## Non-goals / residual risks

- **No network anonymity.** P2P reveals IPs to peer/relay/STUN. **Tor unsupported:** Tor Browser cannot tunnel WebRTC UDP; enabling it can leak the real IP. A Tor-safe mode would need an E2E-encrypted relay over WebSocket via an onion service (not P2P) with relay-visible traffic analysis.
- **No post-quantum confidentiality.** Interoperable Web Crypto lacks X25519/ML-KEM hybrids; P-256 ephemeral keys protect current sessions only. Persistent links/forward secrecy do not address harvest-now/decrypt-later.
- **Reload loses session/resume.** Both tabs stay open; resume is in-memory only; reloading host closes room and all client sessions.
- **Large files depend on browser storage/memory/disk.** OPFS avoids one in-memory copy on supported secure-context browsers, but quota/eviction/write failures/resource limits apply; unsupported browsers use memory. Save copies locally; preview inherits decoder/memory limits; background tabs can be throttled.
- **No archive/folder support;** sequential top-level downloads only; browsers may prompt multiple downloads.
- **Automatic manifest acceptance and additions use the pre-join acknowledgement and the 32-file cap.** The guest acknowledges the trust notice before keys or joining; host approval then auto-sends initial `manifest_ok`, and an accepted empty manifest enables later updates. Listing a file authorises no bytes: each file needs its own local Download click, an unrequested addition is never fetched, and an older protocol peer is rejected at the transport greeting before it can send. A malicious authenticated host can still offer or add large file metadata or churn list entries until the guest closes the page or storage fails; removed unrequested files release immediately; an empty manifest, unrequested files, or removal of unverified additions never completes.
- **Multiple clients share one link while host active.** <=20 clients receive concurrent copies; host approves each and sees each IP via P2P; clients do not learn others' relay ids; each downloads an independent encrypted copy. Closing host ends link/sessions.
- **Compromised endpoints, browser 0-days, malicious extensions and malicious code publishers** are outside cryptographic protection.
- **Relay denies/correlates/observes signaling metadata;** cannot read content with honest endpoints/code. Stats reveal coarse completion/live counts, not unique users, inflatable.
- **STUN/no relay fallback:** without `P2PTRANSFER_STUN_URL`, only LAN/localhost candidates connect; built-in STUN needs direct UDP (not behind HTTP/TLS proxy). Hole punching must succeed or strict NAT/firewalls fail without TURN. STUN is unauthenticated UDP and can be a small reflector bounded by response caps/token buckets.
