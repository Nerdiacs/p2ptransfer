# P2PTransfer protocol v4

This is the normative description of what the browsers and relay implement. Relay topology v2 introduces one persistent host room with up to 20 independently authenticated clients. Per-client session cryptography uses suite v2; version 2 renames the cryptographic domain-separation namespace to `p2ptransfer` and changes the transport greeting accordingly. Its fixed vectors in `web/tests/vectors/protocol-vectors.json` are verified by both JavaScript and an independent Go standard-library test (`internal/protocoltest`). Session control protocol v3 adds versioned manifest snapshots, stable file IDs and authenticated manifest updates over the existing control channel; an initial snapshot may contain zero files and later updates may add the first file. Relay WebSocket messages use version 3 for `create`/`join` so clients built for the previous cryptographic suite are rejected before pairing.

## 1. Roles, link and room lifetime

- **Host** (`h`): owns the files, opens one persistent room over a WebSocket, approves each client, and sends data.
- **Client/guest** (`g`): opens the link, requests to join, compares its verification code with the host, and receives data.
- **Relay**: untrusted WebSocket rendezvous/signaling service. It never receives file content, manifests, names, hashes, private keys, shared secrets, or verification codes.

Link: `https://<origin>/receive/<roomId>#k=<hostPub>`

- `roomId`: 16 random bytes from a CSPRNG, encoded as 22-character unpadded base64url.
- `hostPub`: 65-byte uncompressed P-256 public key (`0x04 || X || Y`), unpadded base64url.
- The fragment is read locally and removed from the visible URL with `history.replaceState`; browsers do not send fragments to servers.

Identity and key separation:

- The host generates one ephemeral identity per room and keeps its non-extractable private key in memory while the room is open. The same link and host identity may be used by several clients.
- Each client generates a fresh ephemeral identity for every join attempt. Private keys are non-extractable Web Crypto `CryptoKey`s and are never stored or transmitted.
- Each accepted client derives its connection independently from the host key and that client's public key. The transcript includes `roomId`, `hostPub` and that client's `guestPub`, so every client gets distinct symmetric keys, authentication tokens and a distinct SAS. Client sessions never share transport or file keys.

Room lifetime and capacity:

- A room exists only while its host WebSocket is attached. There is no time-based room expiry and the link remains usable for as long as the host keeps the tab/session open.
- A room has at most 20 client slots (pending plus accepted). A full room rejects new joins with `room_full`. Removing a slot frees capacity for the same link.
- Pending requests must be accepted or denied within `PendingTTL`. A pending request times out or disappears if that guest disconnects; the room and other clients are unaffected.
- Denying a pending request removes only that request. The host may approve additional clients without rotating the room or link.
- An accepted client that loses its signaling socket keeps its slot and session state so it can resume with its guest ticket and the host sees it as disconnected. The host can explicitly remove that slot.
- Closing the host session, closing the host page/socket, or a host WebSocket disconnect deletes the room, every pending/accepted slot, every session and all associated routing immediately. Every connected guest receives `closed {reason:"host_left"}` (or `removed` for an explicit single-slot removal). No host state survives the host connection, and a guest ticket cannot recreate it. A host that reconnects after relay loss creates a new room with a fresh ephemeral host identity and link; it never reuses the previous room identity. An already authenticated direct transport is independent of this deletion and may continue until it closes, a peer sends `bye`/`abort`, or completion; it cannot use signaling from the replacement room.

## 2. Cryptography

No algorithm negotiation: cryptographic suite version `2`, ECDH P-256, HKDF-SHA-256, AES-256-GCM, HMAC-SHA-256, SHA-256.

### 2.1 Transcript and shared secret

Let `L16(x)` be the 2-byte big-endian length of `x` followed by `x`; `roomId` is its 22 ASCII characters; public keys are 65 raw bytes.

```
Z              = ECDH(myPrivateKey, peerPublicKey)                  // 32-byte x-coordinate
T              = SHA-256("p2ptransfer/v2/transcript" || 0x00 ||
                         L16(roomId) || L16(hostPub) || L16(guestPub))
```

Both parties validate that peer public keys are uncompressed P-256 points (Web Crypto import). The host derives only after a guest joins; the guest derives before joining.

All symmetric keys use HKDF-SHA-256 with `IKM = Z`, `salt = T`, and distinct UTF-8 `info` strings. Web Crypto performs extract+expand for each derivation:

```
info = "p2ptransfer/v2/" || label
```

| label | length | purpose |
|---|---|---|
| `confirm-host` | 32 B | HMAC key for host transport authentication |
| `confirm-guest` | 32 B | HMAC key for guest transport authentication |
| `sas` | 16 B | verification code material |
| `ctrl/h2g/<b64url(transportId)>` | 32 B | AES-GCM key, host→guest control on one transport |
| `ctrl/g2h/<b64url(transportId)>` | 32 B | AES-GCM key, guest→host control on one transport |
| `data/<fileId>/<epoch>` | 32 B | AES-GCM key for one file in one resume epoch |

Control keys are fresh for every WebRTC transport because `transportId` is a random 16-byte value chosen by the host for every connection. They are not reused across reconnects. Data keys are never reused for a new nonce sequence: resuming or pausing increments the file `epoch`.

### 2.2 Verification code (SAS)

`m = HKDF(..., "p2ptransfer/v2/sas", 16 bytes)`.

- Treat `m[0..4]` as a 40-bit big-endian integer, shift right by 4 bits to get 36 bits, and split into six 6-bit values from most to least significant. Each selects one symbol from the fixed 64-entry list below.
- Treat `m[8..15]` as a 64-bit big-endian integer; `digits = value mod 1,000,000`, zero-padded to six digits.
- Display `symbols[0..5]` and `digits[0..2] " " digits[3..5]` (for example `🍎 🏀 🍄 🥬 🍇 🍊  388 778`).

Symbols (index order 0-63):

```
🍎 🍊 🍋 🍉 🍇 🍓 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥕
🌽 🥔 🍄 🥬 🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮
🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🚗 🚕 🚌 🚑 🚒 🚜 🛴 🚲
🚂 🚁 🚀 🚤 🚢 🚦 ⚓ ⚽ 🏀 🏈 🎾 🏐 🎱 🎸 🎺 🎲
```

Both users MUST compare the full sequence out of band (the chat/call used to share the link), not through the website. The code has 56 bits of combined display entropy; a mismatching malicious relay causes different codes and cannot make both endpoints display the same code and complete authentication.

### 2.3 Transport authentication

A WebRTC `RTCPeerConnection` carries one ordered, reliable `RTCDataChannel` (`binaryType = "arraybuffer"`). DTLS is not trusted for application identity.

On channel open, the host sends one text message: `p2ptransfer2:hello:<b64url(transportId)>` where `transportId` is 16 random bytes generated with the transport. The guest rejects duplicates, malformed values, binary frames before HELLO, or HELLO on a guest-to-host path.

Both sides derive control keys and send this as control counter 0:

```
{"t":"auth","token":"<base64url>"}    // 32-byte HMAC-SHA256 output
token = HMAC-SHA256(K_confirm_role,
          "p2ptransfer/v2/auth" || 0x00 || role || 0x00 || T || transportId)
```

The receiver verifies with the peer role's key before marking the transport authenticated. Only one auth message is allowed; further auth frames are a protocol error. A fresh random `transportId` and fresh derived keys make replayed old-transport frames fail and prevent lost controls from desynchronising a new transport.

### 2.4 Frame format

All control and data frames share a 22-byte header and AES-256-GCM:

```
offset size field
0      1    version = 1
1      1    channel (1 = control, 2 = data)
2      4    fileId   (u32 BE; 0 for control)
6      4    epoch    (u32 BE; 0 for control)
10     8    counter  (u64 BE)
18     4    ciphertextLength (u32 BE; includes 16-byte GCM tag)
```

- Nonce: 12 bytes = four zero bytes followed by the 8-byte counter.
- AAD: `header || T` (54 bytes).
- Counter starts at 0 for each `(key)` and increments by exactly one. Receivers reject wrong keys, fields, lengths, counters, or tags. Keys are unique per transport or per file epoch, so nonces never repeat.
- A guest records every accepted `transportId` for the session and rejects a repeated HELLO with `transport_replay`; a host never generates a duplicate `transportId` and bounds the session to 256 transports. Control frame headers, bucket sizes and the 65,574-byte maximum total frame size are validated before AES-GCM decryption. Data frame headers are validated before decryption and require the expected file, epoch and counter.
- **Control frame:** plaintext is padded to a bucket of 256, 1024, 4096, 16384, or 65536 bytes. Layout: `jsonLength u32 BE || JSON UTF-8 || random padding`. `ciphertextLength = bucket + 16`. Maximum JSON is 65532 bytes. Removing padding yields a JSON object; unknown shapes are protocol errors.
- **Data frame:** exactly 16384 bytes on the wire. Plaintext is 16346 bytes: `kind u8 || dataLength u16 BE || data || random padding`.
  - `kind=1` DATA: `1 <= dataLength <= 16343`.
  - `kind=2` NOISE: `dataLength=0`; authenticated decoy, discarded by the receiver.
  - `kind=3` END: `dataLength=0`; commits the file after full verification.

Padding bytes are generated from a CSPRNG pool and are encrypted; receivers ignore their contents. Fixed-size records plus random NOISE records hide file boundaries and exact sizes from observers without keys.

### 2.5 Control messages

After authentication, control frames carry one of these objects (all fields required unless noted):

| Message | Direction | Fields / meaning |
|---|---|---|
| `auth` | both | `token`; first control frame only |
| `manifest` | h→g | `rev`, `files:[{id,name,size,root}]`; 0-32 files (zero is a valid empty initial list), `rev` uint32 >= 1, unique ids 1..2^32-1, canonical sanitized names ≤200 UTF-8 bytes, safe-integer sizes, base64url 32-byte Merkle roots. Sent initially and, while the guest has not accepted, again with a newer `rev` to replace the pending snapshot |
| `manifest_ok` | g→h | `rev`; guest accepts an offered initial manifest revision; only valid once |
| `manifest_update` | h→g | `rev`, `files:[{id,name,size,root}]`; newer full snapshot after acceptance. `rev` increases; surviving ids keep identical `name`/`size`/`root` and relative order; new ids are greater than every id ever seen in this session and are appended in increasing order; removed ids disappear; at least one add/remove; 0-32 files |
| `manifest_update_ok` | g→h | `rev`, `files:[{id,verified,bytes,epoch}]`; guest applied that update and reports state for the new manifest; verified implies full size; existing unverified files advance epoch and reset counters, new files start at epoch 0 |
| `ack` | g→h | `fileId, epoch, next, bytes`; all committed records < next; bytes appended to current file |
| `file_done` | g→h | `fileId, epoch`; sent after END verified and persisted |
| `resume_state` | g→h | `accepted` boolean, `rev`, `files:[{id,verified,bytes,epoch}]`; on later transports or after `resume_please`. When `accepted=false`, `files` must be empty and `rev` is the pending revision or 0; host re-sends `manifest` |
| `paused` | h→g | Host drained all sent records and is paused |
| `resume_please` | h→g | Ask guest for fresh epochs and committed positions |
| `decline` | g→h | Guest declines manifest; terminal |
| `bye` | both | Graceful local end; terminal |
| `abort` | both | `code`; fatal protocol error; terminal |

A control message with unknown type, missing/extra keys, invalid values, or out-of-order state is a protocol error. On protocol/authentication failure the receiver closes locally and does not accept partial files.

## 3. Transfer and resume

### 3.1 Manifest, consent and list updates

After authentication on the first transport, the host sends its manifest (all fields are encrypted), including when it currently has no shared files. The guest validates it and displays names/sizes; an empty list is explicitly identified as having no files yet. No data is sent until the guest accepts (`manifest_ok`). The initial consent explicitly covers later list updates: the host may add or remove files while the client stays connected. Accepting an empty initial manifest is consent to receive files added later automatically; it does not complete the session or count as a completed transfer.

- The initial manifest may be replaced while consent is pending by another `manifest` with a higher revision (guest updates the review screen without accepting). If that replacement crosses a guest's `manifest_ok` for an older revision, the accepted guest applies the newer offered snapshot as a manifest update and answers with `manifest_update_ok`; the host accepts the stale `manifest_ok` only as consent and waits for the newer revision's acknowledgement. New IDs still follow the same immutable/append/fresh-id rules.
- Each shared file gets a stable monotonic 32-bit `fileId` that is never reused within the room, and every snapshot has a monotonic 32-bit `rev`. File keys stay scoped by `(fileId, epoch)`, so a fresh fileId always starts with fresh keys and nonces.
- After acceptance, the host publishes any change as `manifest_update` with the full current snapshot. The guest validates the strict transition rules and applies it automatically without another prompt; malformed, replayed, out-of-order, reused-id, reordered, changed-metadata or out-of-range updates abort the session.
- At most one update is pending per client; host waits for `manifest_update_ok` before starting data for an added file. `manifest_update_ok` reports per-file state: existing unverified files advance epoch and reset record counts, new files start at epoch 0, verified files remain verified, and removed unverified sinks are discarded. The host adopts the guest's reported bytes and epochs before resuming.
- Removal can happen at any time, including while that file is streaming or paused. The host stops sending records for the removed file, serializes the update behind already-sent data frames, discards the unfinished runner, and waits for the guest's acknowledgement before sending further data. Because the DataChannel is ordered, the guest processes all earlier data frames before applying the update, then drops the partial file and keeps any remaining verified files. Stale ACKs for the discarded attempt are ignored while a sync is pending.
- A session is complete only after at least one file has been verified during the session and every file in the current manifest is verified. An empty manifest alone, or removing an added file before any file verified, is never complete; once files were delivered, removing them does not undo completion. `complete` may occur again if new files are added after a session completed; the UI reopens the transfer. The relay `complete` report stays idempotent and is sent at most once per accepted client session, and only after at least one file completed.
- Client presentation keeps verified files whose local copies were downloaded even if the host later removes them, marking them as retained and not offering another download; files removed before download are removed from the client list. This retention is local UI behavior and does not alter protocol state.

### 3.2 File streaming

- After the client is synchronized to the current manifest, files are sent sequentially in manifest order, each in its own epoch key. The guest sends `ack` every 8 records and after END. The host keeps at most 64 unacknowledged records in flight (about 1 MiB) and never reuses a counter within an epoch key. Each ACK must advance the committed record counter and carry the exact cumulative data-byte offset implied by the records sent before `next`; duplicate, decreasing or inconsistent ACKs and ACKs beyond the expected cadence fail the session. `file_done` is accepted only after END was sent, every record was acknowledged and the full declared byte size was acknowledged.
- The host constructs a plan per file attempt: remaining data records, random NOISE count, then END. NOISE positions are random among non-END slots. The initial `remaining = size - committedBytes`.
- Padding mode selected by the host: `balanced` (extra 0-10% of remaining bytes), `strong` (0-25% if remaining ≤64 MiB, otherwise 0-15%), `off` (0 NOISE). Extra is capped at 128 MiB per attempt. Extra is chosen uniformly with a CSPRNG fraction and converted to NOISE records; at least one NOISE record is added for non-off modes. After resume, the remaining size is used again, but the host maintains a cumulative per-file decoy budget of `maxDecoysForBytes(file.size)` across all epochs and stops adding NOISE when it is exhausted. The guest accepts at most `ceil(remaining/16343) + maxDecoys(remaining) + 3` records per epoch and at most `maxDecoysForBytes(file.size)` NOISE records cumulatively for that file, bounding memory/DoS.
- Receiver: expected active file is the first unverified file in manifest order. Frame fileId, epoch, and counter must match; otherwise protocol error. A manifest update discards removed partial files and advances epochs for surviving unverified files before the host resumes. Authenticated DATA plaintext is appended in order to the receiver's session sink (tab-scoped OPFS when available, otherwise an in-memory Blob sink); NOISE is discarded. A sink write failure stops the session locally without acknowledging the failed bytes. Structural sink appends may be buffered, but each protocol ACK is sent only after an explicit durable flush covering all bytes named by that ACK. END requires committed bytes == size. The receiver computes the Merkle root incrementally as bytes arrive and compares it with the manifest root before closing/committing the sink and marking the file verified. Only then are `ack` and `file_done` sent, and the verified Blob/File becomes available for saving or preview. A sink that cannot be written is discarded; no partial file is offered.
- Sender marks the file complete on `file_done`; on the last file both sides enter complete state, which a later manifest addition reopens. File bytes are never rendered in the application document; explicit media preview is isolated as described in `SECURITY.md` SEC-13 and `docs/threat-model.md` T11 (not part of the wire protocol).

### 3.3 Merkle root

- Leaf size 1 MiB. For leaf index `i` (u64 BE), byte length `n` (u64 BE): `SHA-256("p2ptransfer/v2/merkle-leaf" || 0x00 || i || n || leafBytes)`.
- Internal node: `SHA-256("p2ptransfer/v2/merkle-node" || 0x00 || left || right)`. With an odd node count at a level, the final node is promoted unchanged to the next level.
- Empty file: `SHA-256("p2ptransfer/v2/merkle-empty" || 0x00)`.

The receiver accumulates leaves while decrypting, so verification does not re-read staged bytes.

### 3.4 Pause, transport failure, and resume

- **Pause (host):** finish the current eight-record ACK batch (at most seven more non-END records), then stop starting new records; wait until every sent record is acknowledged (or the transport dies). Send `paused`. Guest keeps committed bytes and handles. Resume sends `resume_please`; each side derives the next epoch key.
- **Transport failure:** either side tears down the local `RTCPeerConnection`; committed staged bytes, Merkle state, and verified-file handles stay in tab memory/session storage. The host signals readiness via the relay (reconnecting with its HMAC ticket if needed), and creates a new offer. New connections have fresh transportId, control keys, and auth. The guest answers the offer.
- **Every later authenticated transport:** once any in-flight data write from the old transport settles, the guest increments `epoch` for every unverified file, resets its expected record counter, and sends `resume_state` with its manifest `rev`, committed bytes and verified flags. Host validates: when `rev` equals its current revision it checks the file state exactly (bytes ≤ size, verified ⇒ bytes == size), adopts epochs, skips verified files, and resumes at each committed byte. When `rev` is older it sends the current snapshot as `manifest_update`; the guest reconciles the diff against its old snapshot, advances epochs for surviving unverified files, reports the new state in `manifest_update_ok`, and only then does the host continue. A revision newer than the host's current one is a protocol error. The host also keeps an authoritative per-file ledger: every unverified resume or update epoch must be strictly greater than the highest epoch ever used for that file, and an `accepted:false` reset is rejected after any manifest acceptance or key use. Host adopts epochs only from authenticated guest state; nonces never repeat.
- If the guest has not accepted the manifest, `resume_state` has `accepted=false`, `rev` is its pending revision (or 0) and `files` is empty; host re-sends the current `manifest`.
- A page reload destroys all in-memory keys and session state; resume is impossible. The app shows a terminal error; a new link is required. Staged receiver files are cleaned up on session end/fatal error and abandoned directories are swept by a later visit using Web Locks.
- Signaling discovery: after a client slot is accepted, the relay issues that guest an HMAC resume ticket tied to its slot. A guest that loses its signaling socket reconnects with `resume` + ticket and receives `resumed`; the long-lived host socket receives `peer_online {client}`. Signal messages are not queued while a guest is offline (`error code=peer_offline`); guests re-offer with `{ "t":"request_offer" }` inside signal data when they lack a transport, and the host re-offers. Host socket loss ends the room instead of resuming it. A guest that receives `host_left` while its authenticated direct transport is still usable keeps that transport and does not attempt signaling again; `bye`, `abort`, completion, transport loss or an explicit host removal decides its terminal state.

## 4. Relay WebSocket protocol

Endpoint `/ws`; JSON text messages only; no compression; inbound message limit 70 KiB; read limit enforced; server pings every 25 s; bounded send queue (64 messages, slow clients closed). Origin must be in `P2PTRANSFER_PUBLIC_ORIGINS` or equal the request Host. Requests before binding have 20 s to bind; cleanup runs every 200 ms.

All client identifiers (`client`) are 22-character canonical base64url encodings of 16 random bytes generated by the relay. Hosts address one slot by this opaque identifier; guests never choose or learn another client's identifier, public key, address or session ticket.

Client→server (strict JSON, no unknown fields):

| type | fields | notes |
|---|---|---|
| `create` | `v:3` | Unbound host only. Rate-limited. Creates a room whose lifetime is the host socket. Replies `created`. |
| `join` | `v:3`, `room`, `pub` | Unbound guest only. `pub` must be canonical base64url of 65 bytes starting `0x04` (structural check only). Room must exist and have fewer than 20 slots. Creates a pending slot, replies `waiting`, and sends `request` to the host. Full room: final `closed {reason:"room_full"}`. |
| `resume` | `ticket` | Unbound guest only. Verifies the guest ticket and requires an existing accepted slot in a live host room. Never creates room/session state. Replaces any previous guest socket for that slot. |
| `decision` | `client`, `accept:boolean` | Bound host only. Pending slot only. Accept converts the slot into an accepted session for that guest; deny removes the pending slot and closes the guest with `rejected`. A well-formed reference to a missing, already-decided, or disconnected slot returns non-fatal `error {code:"stale_client", client}` and keeps the room alive. |
| `remove` | `client` | Bound host only. Removes a pending or accepted slot, deletes its session, and closes any attached guest with `closed {reason:"removed"}`. Unknown slots return non-fatal `error {code:"stale_client", client}`. |
| `complete` | `client` | Bound host only, accepted slot only. Host reports that this accepted client session finished with at least one verified file and `SecureSession` `complete` (all current manifest files verified and `file_done` acknowledged). No reply. Idempotent per session: duplicate reports, retries, later manifest updates that add files, and guest resumes do not increment again; pending/unknown/removed clients return non-fatal `error {code:"stale_client", client}`; extra fields remain `bad_message`. Empty accepted sessions and sessions where only unverified additions were removed never report. Feeds only the aggregate completed-transfer counter and carries no file names, counts, sizes, hashes, or keys. |
| `close` | none | Bound host only. Tears down the room, all slots/sessions, and closes every guest with `host_left`; host receives final `closed {reason:"closed"}`. |
| `signal` | host: `client`, `data`; guest: `data` | `data` is a non-empty string ≤64 KiB. Host signals are routed only to the addressed accepted guest; guest signals are routed only to the host, annotated with that guest's `client` id. Never queued. Offline guest: `error {code:"peer_offline", client}` to host. Unknown/stale host target: non-fatal `error {code:"stale_client", client}`. The relay checks the encoded outbound frame before enqueue: oversized/over-expanded signals reject the sender (`bad_message` for a guest) without closing the recipient; host signals over the data/encoded bound return non-fatal `error {code:"signal_too_large", client}`. Each connection has a per-signal byte token bucket (64 KiB/s sustained, 256 KiB burst); exceeding it returns non-fatal `error {code:"rate_limited", client}` to a host sender or closes a guest sender with final `rate_limited`. Hosts also ignore `request_offer` while an unauthenticated transport attempt is in progress so untrusted signaling cannot churn transport ids. |

Server→client:

- `created {room}` (host)
- `waiting` (guest)
- `request {client, pub}` (host)
- `accepted {client}` (host, after its accept decision)
- `accepted {session, ticket, expiresIn}` (guest; `expiresIn` is the guest resume-ticket lifetime)
- `request_closed {client, reason}` (host; reasons include `guest_left`, `pending_timeout`, `rejected`)
- `signal {data}` (guest) / `signal {client, data}` (host)
- `peer_offline {client}` / `peer_online {client}` (host; guest signaling presence for an accepted slot)
- `error {code, client?}` (`peer_offline`, `stale_client`, `signal_too_large`, `peer_busy`, `rate_limited`; unknown codes are ignored by clients)
- `resumed {session, peerOnline:true, expiresIn}` (guest)
- final `closed {reason}` followed by WebSocket close. Reasons: `unavailable`, `rejected`, `removed`, `room_full`, `host_left`, `guest_left`, `pending_timeout`, `rate_limited`, `busy`, `invalid_ticket`, `bad_message`, `closed`, `expired`, `internal`. Unknown/invalid rooms yield `unavailable`. `unavailable`, `rejected`, `host_left`, `removed`, `room_full`, `invalid_ticket`, `bad_message`, `closed`, `expired`, `internal` are terminal for that guest connection.

Tickets: `base64url(JSON{sid,role:"g",exp}) || "." || base64url(HMAC-SHA256(secret, body))`. They authorize only guest signaling resume for one accepted slot while that session still exists in a live host room. They are not bearer access to files and cannot recreate state after host close, host disconnect, relay restart, slot removal or ticket expiry. There are no host tickets; the host's live WebSocket owns the room.

Lifecycle details:

- No waiting-room TTL exists. The link is valid while the host is attached to the room. Pending decisions must complete within `PendingTTL`.
- Host disconnect (socket close/error) removes the room and every slot/session and closes all pending and accepted guests with `host_left`; pending guest disconnect removes that pending slot and sends the host `request_closed {reason:"guest_left"}`.
- Accepted guest disconnect keeps its slot (offline), deletes no session, sends the host `peer_offline {client}`, and allows `resume` with the guest ticket. Resume rebinds the slot, closes any previous guest socket for that slot as replaced, and sends the host `peer_online {client}`.
- The host socket must stay connected to keep the link and signalling available. Existing authenticated DataChannels continue delivering data independently of relay availability, but new joins and transport renegotiation require the room/host signalling path.
- Active sessions do not time out. `P2PTRANSFER_SESSION_TTL` limits only the lifetime of an issued guest resume ticket (rounded up to whole Unix seconds at issuance).
- The host may send one `complete {client}` per accepted slot after its `SecureSession` completes with at least one verified file, only when `/api/config` has `stats:true`; later manifest updates that reopen the session do not authorize another report. The relay marks that session counted and increments the aggregate counter once outside the hub mutex. Stats are enabled by default with `P2PTRANSFER_STATS_FILE` defaulting to `<temp>/p2ptransfer-stats`; an explicit empty path or unavailable storage disables stats. When disabled, clients send no completion reports, no counter file is written, and `/api/stats` returns `{"enabled":false}`. The live-session counter is computed from existing hub state (host room attached, accepted session, guest socket attached), excludes pending/offline slots, and is never persisted. `/api/stats` returns decimal strings `{enabled,completedTransfers,activeSessions}` when enabled; no file or identifier data is exposed. An accepted empty session can remain live while waiting for files, but never increments the completed counter.
- `P2PTRANSFER_TRUST_PROXY=true` is required to honor `X-Forwarded-For` for rate limiting; otherwise the socket peer address is used.
- Rate limits: host room creation 30/min burst 10; guest joins 60/min burst 30 (per IP); WebSocket connections per IP 64 and concurrent rooms per IP 32; each connection has a 200-message burst and 100 messages/second sustained inbound limit plus a 256 KiB burst / 64 KiB per second signal-byte budget. Limits: `MaxRooms`, `MaxConnections`, the fixed 20 slots per room, and bounded outbound queues (64 messages and 512 KiB). Inbound JSON must be valid UTF-8 with lowercase, unique, type-specific fields; duplicate keys, case variants, invalid UTF-8, trailing data and extraneous fields are `bad_message`. Peer-controlled signal data is checked against the encoded 70 KiB frame bound before enqueue so escaped JSON cannot close the recipient; oversized/over-expanded signals reject the sender instead. Relayed signals use a non-fatal queue attempt: a full recipient queue returns `error {code:"peer_busy", client}` to the host or rejects the guest with `rate_limited` instead of disconnecting the recipient. Stale host slot commands return non-fatal errors; malformed host frames still close that connection and its room. The host auto-start gate is local: only the host's own Accept action may turn `accepted` into a session, never a relay message alone.

Relay logs contain warnings/errors about process state only; connection identifiers, client ids, public keys, tickets, SDP/ICE, IP addresses, file facts and counts are never logged by the application.

## 5. Limits and versioning

- Clients per room: at most 20 pending+accepted slots.
- Files per manifest: 0-32 active entries. An empty initial manifest is valid and requires explicit guest acceptance; files may be added later through normal updates. Unique ids 1..2^32-1, monotonically assigned and never reused; snapshot revision uint32 >= 1, strictly increasing on updates; sanitized name ≤200 UTF-8 bytes; file size is a JSON safe integer (0 to 2^53-1) capped at 256 GiB per file and 512 GiB total per manifest. Completion and completion reporting require at least one verified file in the session.
- Control JSON ≤65,532 bytes; control frame ≤65,574 bytes total; data frame fixed 16,384 bytes; record window 64; ACK interval 8. Receiver limits: 128 queued inbound frames / 2 MiB queued inbound bytes, 512 host-to-guest control frames per transport and 4,096 per session, host-side guest controls bounded by 64 overhead frames / 64 KiB plus host-sent controls and 1 KiB credits (one per 8 sent records plus two per file attempt), at most 32 ignored sync controls per transport, 256 pause/resume cycles, 256 transports per session, 64 pending ICE candidates, SDP ≤64 KiB, and 512 signaling messages per 10-second window with at most 16 offers/answers and 8 `request_offer` messages per window. The host also limits concurrent read buffering to a 1 MiB chunk per client. A violated limit terminates that client session with a specific protocol error; signaling abuse is ignored without tearing down a healthy authenticated transport.
- Metadata inspection limit: 256 MiB per file; files above or unsupported formats are sent only after explicit confirmation (or explicit Keep-all).
- All time/count integers are validated as finite safe integers in the listed ranges; invalid values fail the session.
- Relay message version is 3 for `create`/`join`; version 3 rejects clients built for the earlier cryptography while preserving the v2 relay topology and message fields. The host-only `complete` message remains additive within this version. Session control protocol v3 adds versioned manifests and automatic manifest updates. Per-client cryptographic labels use `p2ptransfer/v2`; version 2 renames the namespace and changes derived keys, authentication tokens and Merkle roots, so its regenerated vectors are checked by both Go and JS. Incompatible changes to any layer require a version bump; cryptographic vector changes must be regenerated and cross-checked by Go and JS.
