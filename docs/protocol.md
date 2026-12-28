# P2PTransfer protocol v5

Normative protocol: relay topology v2 (one persistent host room, <=20 independently authenticated clients), per-client crypto suite v2 (namespace `p2ptransfer/v2`, transport greeting `p2ptransfer3:hello:<transportId>`), session control v4 (versioned manifest snapshots, stable file ids, explicit per-file transfer requests), relay `create`/`join` version 3 (rejects older-crypto clients before pairing). Vectors in `web/tests/vectors/protocol-vectors.json` are verified by JS and independent Go stdlib (`internal/protocoltest`).

## 1. Roles, link and room lifetime

- **Host** (`h`): owns files, opens one persistent WebSocket room, approves each client, sends data.
- **Client/guest** (`g`): opens link, requests to join, compares verification code with host, receives data.
- **Relay**: untrusted WebSocket rendezvous/signaling service. Never receives file content, manifests, names, hashes, private keys, shared secrets or verification codes.

Link: `https://<origin>/receive/<roomId>#k=<hostPub>` where `roomId` is 16 CSPRNG bytes as 22-character unpadded base64url and `hostPub` is a 65-byte uncompressed P-256 public key (`0x04 || X || Y`) as unpadded base64url. The fragment is read locally and removed with `history.replaceState`; browsers never send it.

- The host uses one ephemeral identity per room (non-extractable private key in memory while open); the same link/identity serves several clients. Each client generates a fresh ephemeral identity per join attempt; private keys are non-extractable and never stored/transmitted.
- Each accepted client derives independently from the host key and its own key; the transcript includes `roomId`, `hostPub` and that client's `guestPub`, giving distinct keys, auth tokens and SAS per client. Sessions never share transport/file keys.
- A room exists only while its host WebSocket is attached (no time expiry). It holds <=20 pending+accepted client slots; a full room rejects joins with `room_full`; removing a slot frees capacity. Pending requests must be decided within `PendingTTL`; deny, timeout or pending guest disconnect removes only that request and never rotates the link.
- An accepted client losing its signaling socket keeps its slot/session for guest-ticket resume; the host sees it disconnected and may remove it. Recovery has one 60 s window shared by signaling and WebRTC: reconnecting signaling does not reset it, and it clears only after an authenticated direct transport stays usable for 10 s. The host expires a client still without a stable direct transport at the deadline; the guest enforces the same local deadline.
- Host close/page close/socket disconnect immediately deletes the room, every slot/session and routing; guests receive final `closed {reason:"host_left"}` (or `removed`). No host state survives and guest tickets cannot recreate it. A host reconnecting after relay loss creates a new room with fresh host identity/link, never reusing the old identity. An authenticated direct transport stays usable until it closes, a peer sends `bye`/`abort`, completion or host removal; it cannot use signaling from a replacement room.

## 2. Cryptography

No negotiation: suite version `2`, ECDH P-256, HKDF-SHA-256, AES-256-GCM, HMAC-SHA-256, SHA-256.

### 2.1 Transcript and shared secret

`L16(x)` is 2-byte big-endian length of `x` followed by `x`; `roomId` is its 22 ASCII chars; public keys are 65 raw bytes.

```
Z = ECDH(myPrivateKey, peerPublicKey)                  // 32-byte x-coordinate
T = SHA-256("p2ptransfer/v2/transcript" || 0x00 ||
            L16(roomId) || L16(hostPub) || L16(guestPub))
```

Both validate peer keys as uncompressed P-256 points (Web Crypto import). Host derives after a guest joins; guest derives before joining. Symmetric keys use HKDF-SHA-256 with `IKM=Z`, `salt=T`, distinct UTF-8 `info = "p2ptransfer/v2/" || label` (Web Crypto extract+expand):

| label | length | purpose |
|---|---|---|
| `confirm-host` | 32 B | HMAC key for host transport authentication |
| `confirm-guest` | 32 B | HMAC key for guest transport authentication |
| `sas` | 16 B | verification code material |
| `ctrl/h2g/<b64url(transportId)>` | 32 B | AES-GCM key, host->guest control on one transport |
| `ctrl/g2h/<b64url(transportId)>` | 32 B | AES-GCM key, guest->host control on one transport |
| `data/<fileId>/<epoch>` | 32 B | AES-GCM key for one file in one resume epoch |

Control keys are fresh per WebRTC transport (`transportId` is a random 16-byte host-chosen value per connection). Data keys never reuse a nonce sequence: resume or pause increments the file `epoch`.

### 2.2 Verification code (SAS)

`m = HKDF(..., "p2ptransfer/v2/sas", 16 bytes)`. Treat `m[0..4]` as a 40-bit big-endian integer, shift right 4 bits to 36 bits, split into six 6-bit values most-to-least significant; each selects a symbol from the 64-entry list below. Treat `m[8..15]` as a 64-bit big-endian integer; `digits = value mod 1,000,000`, zero-padded to six digits. Display `symbols[0..5]` and `digits[0..2] " " digits[3..5]` (e.g. `🍎 🏀 🍄 🥬 🍇 🍊  388 778`).

Symbols (index order 0-63):

```
🍎 🍊 🍋 🍉 🍇 🍓 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥕
🌽 🥔 🍄 🥬 🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮
🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🚗 🚕 🚌 🚑 🚒 🚜 🛴 🚲
🚂 🚁 🚀 🚤 🚢 🚦 ⚓ ⚽ 🏀 🏈 🎾 🏐 🎱 🎸 🎺 🎲
```

Both users MUST compare the full sequence out of band (the chat/call sharing the link), not through the website. The code has 56 bits of combined display entropy; a mismatching malicious relay yields different codes and cannot make both endpoints display the same code while completing auth.

### 2.3 Transport authentication

One ordered reliable `RTCDataChannel` (`binaryType="arraybuffer"`) per `RTCPeerConnection`; DTLS is not trusted for application identity. On open, host sends text `p2ptransfer3:hello:<b64url(transportId)>` with a 16-byte random id. Guest rejects duplicates, malformed values, binary frames before HELLO, or HELLO on guest-to-host paths. The greeting version is incompatible with protocol v4 so a cached peer can never receive automatic file data from a v5 host.

Both sides derive control keys and send as control counter 0:

```
{"t":"auth","token":"<base64url>"}    // 32-byte HMAC-SHA256 output
token = HMAC-SHA256(K_confirm_role,
          "p2ptransfer/v2/auth" || 0x00 || role || 0x00 || T || transportId)
```

Receiver verifies with the peer role key before marking the transport authenticated. Only one auth message is allowed; further auth frames are a protocol error. Fresh ids/keys make old-transport replays fail and prevent lost controls from desynchronizing a new transport.

### 2.4 Frame format

All control/data frames share a 22-byte header and AES-256-GCM:

```
offset size field
0      1    version = 1
1      1    channel (1 = control, 2 = data)
2      4    fileId   (u32 BE; 0 for control)
6      4    epoch    (u32 BE; 0 for control)
10     8    counter  (u64 BE)
18     4    ciphertextLength (u32 BE; includes 16-byte GCM tag)
```

- Nonce: 12 bytes = four zero bytes + 8-byte counter. AAD: `header || T` (54 bytes). Counter starts at 0 per key and increments exactly one; receivers reject wrong keys, fields, lengths, counters or tags. Unique keys per transport/file epoch prevent nonce reuse.
- Guest records every accepted `transportId` and rejects repeated HELLO with `transport_replay`; host never generates duplicates and bounds a session to 256 transports. Validate control headers, bucket sizes and 65,574-byte max frame before decryption; data headers require expected file/epoch/counter before decryption.
- **Control frame:** plaintext padded to bucket 256, 1024, 4096, 16384 or 65536 bytes: `jsonLength u32 BE || JSON UTF-8 || random padding`, `ciphertextLength = bucket + 16`, max JSON 65,532 bytes. Unpadded JSON must be an object; unknown shapes are protocol errors.
- **Data frame:** exactly 16,384 bytes on wire; plaintext 16,346 bytes: `kind u8 || dataLength u16 BE || data || random padding`.
  - `kind=1` DATA: `1 <= dataLength <= 16343`.
  - `kind=2` NOISE: `dataLength=0`; authenticated decoy discarded.
  - `kind=3` END: `dataLength=0`; commits file after full verification.

Padding is encrypted from a CSPRNG pool and ignored by receivers. Fixed-size records, random NOISE and in-record padding hide boundaries/exact sizes from observers without keys.

### 2.5 Control messages

After auth, control frames carry one object (all fields required unless noted):

| Message | Direction | Fields / meaning |
|---|---|---|
| `auth` | both | `token`; first control frame only |
| `manifest` | h->g | `rev`, `files:[{id,name,size,root}]`; 0-32 files (zero is valid initial empty list), `rev` uint32 >=1, unique ids 1..2^32-1, canonical names <=200 UTF-8 bytes, safe-integer sizes, base64url 32-byte Merkle roots. Sent initially and, before `manifest_ok`, again with newer `rev` to replace the pending snapshot |
| `manifest_ok` | g->h | `rev`; accepts offered initial revision, valid once |
| `manifest_update` | h->g | `rev`, `files:[{id,name,size,root}]`; newer full snapshot after acceptance. `rev` increases; surviving ids keep identical `name`/`size`/`root` and relative order; new ids exceed every prior id and append in increasing order; removed ids disappear; at least one add/remove; 0-32 files |
| `manifest_update_ok` | g->h | `rev`, `files:[{id,verified,bytes,epoch}]`; applied update with state for new manifest; verified implies full size; existing unverified files advance epoch/reset counters, new files start epoch 0 |
| `file_request` | g->h | `fileId`; explicitly authorises transfer of one current, unverified manifest file. Repeated requests for the same id are idempotent; a request crossing removal of its id is ignored. Never authorises any other file or a later file id |
| `ack` | g->h | `fileId, epoch, next, bytes`; all committed records < next; appended bytes for current file |
| `file_done` | g->h | `fileId, epoch`; after END verified and persisted |
| `resume_state` | g->h | `accepted` bool, `rev`, `files:[{id,verified,bytes,epoch}]`; on later transports or after `resume_please`. If `accepted=false`, `files` empty and `rev` is pending revision or 0; host re-sends `manifest` |
| `paused` | h->g | Host drained sent records and paused |
| `resume_please` | h->g | Ask guest for fresh epochs/committed positions |
| `decline` | g->h | Guest declines manifest; terminal |
| `bye` | both | Graceful local end; terminal |
| `abort` | both | `code`; fatal protocol error; terminal |

Unknown type, missing/extra keys, invalid values or out-of-order state is a protocol error; on protocol/auth failure the receiver closes locally and accepts no partial files.

## 3. Transfer and resume

### 3.1 Manifest, consent and updates

After auth on the first transport, the host sends its manifest (encrypted), including when it has no files. The guest's explicit pre-join acknowledgement of the trust notice authorises automatic acceptance of this initial manifest; no data flows before the guest sends `manifest_ok`, and there is no separate manifest review prompt. An empty initial manifest waits and never completes/counts a transfer. That acknowledgement covers later updates: host may add/remove files while the client stays connected, and added files are accepted automatically into the list. Manifest acceptance and later additions never start a transfer.

- Availability is separate from transfer consent. The guest sees each current file's manifest metadata (name and size) but receives no file bytes until its user clicks that row's Download. The guest then sets a local per-file request flag and sends `file_request` over the authenticated direct channel. The host records the request for that file id only and sends no data for other current files. A manifest update retains requests only for surviving ids; a new or re-added id starts unrequested. Host removal deletes its request. Requests are idempotent and bounded by the normal per-transport guest control budget.
- A request can cross a manifest update that removed its file; the host ignores the stale id without authorising anything else. The guest receiver independently requires the incoming `fileId` to be current, unverified and locally requested before deriving its key or decrypting any record, otherwise the session fails with `data_request`. The transport greeting version gate prevents an older host from sending data before this check exists.

- Before `manifest_ok` arrives, host may replace the offered initial manifest with newer `rev`. If replacement crosses an earlier `manifest_ok`, the accepted guest applies the newer offered snapshot as an update and answers `manifest_update_ok`; host accepts stale `manifest_ok` as consent and waits for the newer acknowledgement. New ids obey the same rules.
- Each shared file gets a stable monotonic 32-bit `fileId` never reused in the room; each snapshot has monotonic 32-bit `rev`. File keys use `(fileId, epoch)`, so a fresh id starts fresh keys/nonces.
- After acceptance, host publishes changes as full-snapshot `manifest_update`; guest validates strict transitions and applies automatically without prompting. Malformed, replayed, out-of-order, reused-id, reordered, changed-metadata or out-of-range updates abort.
- At most one update is pending per client; host waits for `manifest_update_ok` before sending data for an added file. Acknowledgement reports per-file state: surviving unverified files advance epoch/reset record counts, new files start at epoch 0, verified stay verified, removed unverified sinks discard. Host adopts reported bytes/epochs before resuming.
- Removal may happen at any time, including while streaming/paused. Host stops sending that file, serializes the update behind already-sent data frames, discards the unfinished runner and waits for acknowledgement before further data. Ordered delivery makes guest process earlier data frames first, then drop the partial file and keep remaining verified files. Stale ACKs and `file_done` controls for the discarded attempt are ignored while sync is pending, under a bounded allowance scoped to that manifest resync; sending a later update starts a fresh allowance so ordinary repeated edits never accumulate into a flood finding. Removal never ends the client session or direct transport, including when it removes the last file.
- A session completes only after >=1 file verified in the session and every current manifest file is verified. Merely listing an unrequested file therefore keeps the session incomplete; removing it resolves the condition without transferring it. An empty manifest alone, or removing an added file before any verification, never completes; removing delivered files does not undo completion. `complete` may recur if files are added after completion (the guest UI stays active and adds rows); relay `complete` reporting stays once per accepted session and only after >=1 completed file. The guest UI has no completion state.
- Client presentation retains locally downloaded verified files even after host removal, marking them retained and disabling further download; files removed before download disappear. Retention is local UI behavior only.

### 3.2 File streaming

- After manifest synchronization, the host sends only files with an explicit current request, sequentially in manifest order among those requested files, each with its epoch key. Unrequested files are skipped and may be requested later in the same session. Guest sends `ack` every 8 records and after END. Host keeps <=64 unacknowledged records in flight (~1 MiB) and never reuses a counter within an epoch key. Each ACK must advance the committed record counter and carry exact cumulative data-byte offset implied by records before `next`; duplicate, decreasing, inconsistent or off-cadence ACKs fail the session. `file_done` requires END sent, every record acknowledged and full declared size acknowledged. Requesting one file emits `file-requested` to the host UI; when no requested unverified file remains without completing the session the session emits `transfer-idle`.
- Per attempt host plans remaining data records, random NOISE count, then END; NOISE positions random among non-END slots. Initial `remaining = size - committedBytes`.
- Padding mode: `balanced` (extra 0-10% of remaining bytes), `strong` (0-25% if remaining <=64 MiB, else 0-15%), `off` (0 NOISE). Extra capped 128 MiB per attempt, chosen uniformly with CSPRNG fraction and converted to NOISE; non-off adds at least one NOISE. After resume remaining size applies again, but host keeps cumulative per-file decoy budget `maxDecoysForBytes(file.size)` across epochs and stops NOISE when exhausted. Guest accepts <=`ceil(remaining/16343) + maxDecoys(remaining) + 3` records/epoch and <=`maxDecoysForBytes(file.size)` NOISE cumulatively per file.
- Receiver: frame fileId must name a current, unverified, requested manifest file; epoch/counter must match that file's receiver state or the session fails. Manifest update discards removed partials, retains requests for surviving ids, and advances epochs for surviving unverified files before resume. Authenticated DATA appends in order to session sink (tab-scoped OPFS when available, else bounded memory Blob); NOISE discards. Sink write failure stops locally without acknowledging failed bytes. Appends may buffer, but each ACK sends only after a durable flush covering all named bytes. END requires committed bytes == size. Receiver computes Merkle incrementally and compares with manifest root before closing/committing sink and marking verified; only then send `ack`/`file_done` and expose verified Blob/File for saving/preview. Unwritable sinks discard; no partial file offered.
- Sender marks file complete on `file_done`; both sides enter complete on the last file, reopened by a later manifest addition. File bytes never render in the app document; explicit preview is isolated per `SECURITY.md` SEC-13 and `docs/threat-model.md` T11.

### 3.3 Merkle root

- Leaf size 1 MiB. For leaf index `i` (u64 BE), length `n` (u64 BE): `SHA-256("p2ptransfer/v2/merkle-leaf" || 0x00 || i || n || leafBytes)`.
- Internal node: `SHA-256("p2ptransfer/v2/merkle-node" || 0x00 || left || right)`. Odd node count promotes the final node unchanged.
- Empty file: `SHA-256("p2ptransfer/v2/merkle-empty" || 0x00)`.

Receiver accumulates leaves while decrypting; verification does not re-read staged bytes.

### 3.4 Pause, transport failure and resume

- **Pause (host):** finish current eight-record ACK batch (<=7 more non-END records), stop starting records, wait until all sent records are acknowledged (or transport dies), send `paused`. Guest keeps committed bytes/handles. Resume sends `resume_please`; each side derives next epoch key.
- **Transport failure:** either side tears down local `RTCPeerConnection`; committed staged bytes, Merkle state and verified handles stay in tab memory/storage. Within the session recovery window the host signals readiness via relay (reconnecting with HMAC ticket if needed) and retries offers; new connections get fresh transportId/control keys/auth. Guest answers. A working authenticated transport keeps the session alive through signaling loss; if signaling was already unavailable for the full window, losing that transport closes immediately instead of granting another minute. At expiry the host sends `expire`; the relay deletes the slot and final-closes the guest with `connection_lost`. The guest also closes locally if the relay is unreachable. Explicit host end/removal still wins and cancels recovery.
- **Later authenticated transport:** after in-flight writes settle, guest increments `epoch` for every unverified file, resets expected record counter and sends `resume_state` with manifest `rev`, committed bytes and verified flags, then re-sends `file_request` for each unverified file the user already requested before the transport loss. The host retains its requested-id set across transports and ignores the repeated requests. Same rev: host checks exact state (bytes <= size, verified implies full size), adopts epochs, skips verified files and resumes at committed bytes. Unrequested files never become requested through resume. Older rev: host sends current snapshot `manifest_update`; guest reconciles diff, advances epochs for surviving unverified files, reports state in `manifest_update_ok`, then host continues. Newer rev is a protocol error. Host keeps authoritative per-file ledger: every unverified resume/update epoch must strictly exceed the highest epoch ever used for that file; `accepted:false` reset is rejected after any manifest acceptance or key use. Host adopts epochs only from authenticated guest state; nonces never repeat.
- If guest has not accepted, `resume_state` has `accepted=false`, pending `rev` (or 0) and empty `files`; host re-sends current `manifest`.
- Page reload destroys in-memory keys/state; resume is impossible, app shows terminal error and needs a new link. Staged files clean up on session end/fatal error; abandoned OPFS directories are swept by a later visit using Web Locks.
- Signaling discovery: after slot acceptance relay issues a guest HMAC resume ticket tied to that slot. A guest losing signaling reconnects with `resume` + ticket and gets `resumed`; host gets `peer_online {client}`. Signals aren't queued while guest offline (`error code=peer_offline`); guests request a fresh attempt with `{"t":"request_offer"}` inside signal data when lacking a transport; host re-offers. Host socket loss ends the room. A guest receiving `host_left` with a usable authenticated direct transport keeps it and does not retry signaling; `bye`/`abort`/completion/transport loss/explicit removal decides its terminal state.
- Direct attempts: the host creates the initial offer. After an unauthenticated transport fails, the host may alternate the next attempt by sending `offer_request {grant}`; a guest that is not protected by a healthy authenticated transport may start one fresh offer carrying that opaque grant. The host consumes a matching grant before accepting the offer; unsolicited, mismatched, replayed or extra-field offers are ignored. Only one attempt is active at a time. Every attempt uses a fresh `RTCPeerConnection`, offer id and ICE credentials; the host still creates the transport id and remains authoritative for acceptance, manifests and resume. Before signaling, each offer and answer waits for local ICE gathering to complete or a bounded gathering timeout and is built explicitly from the local description plus a bounded in-memory list of gathered local candidates, so the SDP carries those candidates even if the browser does not update `localDescription.sdp`; later candidates still trickle normally. On session signaling readiness both sides advertise inner signal `{t:"cap",v:1}`; host offer creation waits for the peer capability, and offers/answers carry `cap:1`. Missing capability after the bounded wait fails locally as `incompatible-peer` without retrying; capability is a compatibility marker, not authentication. Offer/answer setup, connection checks and application authentication have separate bounded time budgets; timeouts and ICE failure produce local-only failure categories. Candidate and pair summaries used for UI/console progress never cross the wire. A host grant stays valid for the bounded signaling budget; expiry returns retry control to the host. Retry decisions and failure triggers are local diagnostics only and are never signaled.

## 4. Relay WebSocket protocol

Endpoint `/ws`; JSON text only, no compression; inbound message limit 70 KiB, enforced read limit; 25 s server pings; bounded send queue (64 messages, 512 KiB; slow clients closed). Origin must be in `P2PTRANSFER_PUBLIC_ORIGINS` or equal request Host. Unbound requests have 20 s to bind; cleanup every 200 ms. Client ids (`client`) are 22-char canonical base64url of 16 random relay bytes; hosts address slots by id, guests never choose/learn another client's id, public key, address or ticket.

Client->server (strict JSON, no unknown fields):

| type | fields | notes |
|---|---|---|
| `create` | `v:3` | Unbound host only; rate-limited; creates room owned by host socket; replies `created`. |
| `join` | `v:3`, `room`, `pub` | Unbound guest only. `pub` canonical base64url of 65 bytes starting `0x04` (structural only). Room exists with <20 slots; creates pending slot, replies `waiting`, sends host `request`. Full room: final `closed {reason:"room_full"}`. |
| `resume` | `ticket` | Unbound guest only. Verifies guest ticket, requires existing accepted slot in live host room, never creates state, replaces previous guest socket for slot. |
| `decision` | `client`, `accept:boolean` | Bound host only, pending slot only. Accept -> accepted session; deny removes pending slot and closes guest `rejected`. Missing/already-decided/disconnected slot -> non-fatal `error {code:"stale_client", client}`, room stays alive. |
| `remove` | `client` | Bound host only. Removes pending/accepted slot/session, closes attached guest `removed`. Unknown -> non-fatal `stale_client`. |
| `expire` | `client` | Bound host only, accepted slot only. Host recovery deadline expired: removes slot/session and closes attached guest with final `connection_lost`. Unknown, pending, removed or already expired -> non-fatal `stale_client`. |
| `complete` | `client` | Bound host only, accepted slot only. Reports session finished with >=1 verified file and `SecureSession` `complete` (all current manifest files verified and `file_done` acknowledged). No reply. Idempotent: duplicates/retries/later updates/resumes do not increment again; pending/unknown/removed -> non-fatal `stale_client`; extra fields -> `bad_message`. Empty sessions and removed-only unverified additions never report. Feeds only aggregate completed count, no file facts. |
| `close` | none | Bound host only. Tears down room/slots/sessions, closes guests with `host_left`; host gets final `closed {reason:"closed"}`. |
| `signal` | host: `client`, `data`; guest: `data` | `data` non-empty string <=64 KiB. Host signals route only to addressed accepted guest; guest signals route only to host annotated with that guest's `client`. Never queued. Offline guest -> `error {code:"peer_offline", client}` to host. Unknown/stale host target -> non-fatal `stale_client`. Relay checks encoded outbound frame before enqueue: oversized/over-expanded signals reject sender (`bad_message` for guest) without closing recipient; host over bound -> non-fatal `error {code:"signal_too_large", client}`. Per-connection signal byte bucket (64 KiB/s sustained, 256 KiB burst); excess -> non-fatal `rate_limited` to host or final `rate_limited` close for guest. Hosts ignore `request_offer` during an unauthenticated transport attempt. |

Server->client:

- `created {room}` (host); `waiting` (guest); `request {client, pub}` (host); `accepted {client}` (host, after its accept decision); `accepted {session, ticket, expiresIn}` (guest); `request_closed {client, reason}` (host; reasons `guest_left`, `pending_timeout`, `rejected`); `signal {data}` (guest) / `signal {client, data}` (host); `peer_offline {client}` / `peer_online {client}` (host); `resumed {session, peerOnline:true, expiresIn}` (guest).
- `error {code, client?}` codes: `peer_offline`, `stale_client`, `signal_too_large`, `peer_busy`, `rate_limited` (unknown ignored by clients).
- Final `closed {reason}` then WebSocket close. Reasons: `unavailable`, `rejected`, `removed`, `room_full`, `host_left`, `guest_left`, `pending_timeout`, `rate_limited`, `busy`, `invalid_ticket`, `bad_message`, `connection_lost`, `closed`, `expired`, `internal`. Unknown/invalid rooms -> `unavailable`. `unavailable`, `rejected`, `host_left`, `removed`, `room_full`, `invalid_ticket`, `bad_message`, `connection_lost`, `closed`, `expired`, `internal` are terminal for that guest connection.

Tickets: `base64url(JSON{sid,role:"g",exp}) || "." || base64url(HMAC-SHA256(secret, body))`. Authorize only guest signaling resume for one accepted slot while its session exists in a live host room; not file access and cannot recreate state after host close/disconnect, relay restart, slot removal or expiry. No host tickets; the live host socket owns the room.

Relay behavior and limits:

- No waiting-room TTL (link valid while host attached); pending decisions within `PendingTTL`. Host disconnect removes room/slots/sessions and closes pending+accepted guests `host_left`; pending guest disconnect removes pending slot and sends host `request_closed {reason:"guest_left"}`. Accepted guest disconnect keeps offline slot/session, sends host `peer_offline {client}`, allows ticket `resume`; resume rebinds slot, closes prior guest socket as replaced and sends host `peer_online {client}`.
- Host socket staying connected sustains link/signaling; authenticated DataChannels continue independently, but new joins/renegotiation need the room/host path. Active sessions do not time out; `P2PTRANSFER_SESSION_TTL` bounds only issued guest ticket lifetime (rounded up to whole Unix seconds).
- Host may send one `complete {client}` per accepted slot after `SecureSession` completes with >=1 verified file, only when `/api/config` reports `stats:true`; later updates reopening the session do not authorize another report. Relay marks counted and increments aggregate counter once outside hub mutex. Stats enabled by default at `P2PTRANSFER_STATS_FILE` default `<temp>/p2ptransfer-stats`; explicit empty/unavailable disables (no reports, no file, `/api/stats` -> `{"enabled":false}`). Live-session count derives from hub state (host attached, accepted session, guest socket attached; pending/offline excluded), never persisted. Enabled `/api/stats` returns decimal strings `{enabled,completedTransfers,activeSessions}`; no file/identifier data. Accepted empty sessions may stay live waiting but never increment completed. `P2PTRANSFER_TRUST_PROXY=true` required to honor `X-Forwarded-For` for rate limiting; otherwise socket peer address.
- Session recovery: one 60 s window per accepted session while no stable authenticated direct transport exists; 10 s continuous authentication clears it. Signaling retries use jittered bounded backoff with an attempt timeout and never reset the window. Timers are wakeups only; elapsed time is checked on every event and wake. Signaling alone or `resumed` never clears it. A stable direct session does not expire when signaling is lost; its signaling retry continues, but if the transport later fails after the shared window has elapsed it closes immediately. Signaling and WebRTC never receive nested separate windows. The host expires the slot through `expire`; the guest also closes locally when its own deadline passes.
- Rate limits: host room creation 30/min burst 10; guest joins 60/min burst 30 (per IP); WebSocket connections/IP 64; concurrent rooms/IP 32; per connection 200-message burst + 100 msg/s sustained inbound plus 256 KiB burst / 64 KiB per second signal-byte budget. Other limits: `MaxRooms`, `MaxConnections`, fixed 20 slots/room, outbound queue 64 messages/512 KiB. Inbound JSON: valid UTF-8, lowercase unique type-specific fields; duplicate keys, case variants, invalid UTF-8, trailing/extraneous fields -> `bad_message`. Signals checked against encoded 70 KiB frame bound before enqueue; oversized/over-expanded rejects sender. Relayed signals use non-fatal queue attempts: full recipient queue -> `error {code:"peer_busy", client}` to host or guest rejection `rate_limited`, never disconnecting recipient. Stale host slot commands return non-fatal errors; malformed host frames close that connection/room. Session start gate is local: only host Accept turns `accepted` into a session.
- Relay logs contain only process-state warnings/errors; never connection ids, client ids, public keys, tickets, SDP/ICE, IPs, file facts or counts.

## 5. Limits and versioning

- Clients/room: <=20 pending+accepted slots. Files/manifest: 0-32 active entries; an empty initial manifest is valid, is accepted automatically after the pre-join acknowledgement, and allows later additions. Ids 1..2^32-1 monotonic never reused; rev uint32 >=1 strictly increasing on updates; sanitized name <=200 UTF-8 bytes; size JSON safe integer (0..2^53-1), <=256 GiB/file and <=512 GiB total/manifest. Completion/reporting requires >=1 verified file in session and every current file explicitly requested and verified; listing files is not transfer consent.
- Control JSON <=65,532 bytes; control frame <=65,574 bytes; data frame fixed 16,384 bytes; window 64; ACK interval 8. Receiver limits: 128 queued inbound frames / 2 MiB, 512 host->guest control frames per transport and 4,096 per session, host-side guest controls bounded by 64 overhead frames / 64 KiB plus host-sent controls and 1 KiB credits (one per 8 sent records + two per file attempt), <=32 ignored sync controls per manifest resync, 256 pause/resume cycles, 256 transports/session, 64 pending ICE candidates, SDP <=64 KiB, bounded local ICE gathering wait (2.5 s) before offer/answer signaling, 512 signaling messages/10 s with <=16 offers/answers and 8 `request_offer` or `offer_request` grants/window. Host concurrent read buffering <=1 MiB chunk/client. Violations terminate that client session with a specific protocol error; signaling abuse is ignored without tearing down a healthy authenticated transport.
- Metadata inspection <=256 MiB/file; larger/unsupported formats send only after explicit confirmation (or Keep-all). All time/count integers must be finite safe integers in listed ranges; invalid values fail the session.
- Relay `create`/`join` version 3 rejects earlier cryptographic clients while preserving v2 relay topology/message fields; host-only `complete` is additive. Session control v4 adds explicit `file_request` gating and the v3 transport greeting makes the change fail closed against cached v3-control peers. Guest-created transport offers and `offer_request` grants are additive transport signaling, but the inner signaling capability version is now 1: new peers require `cap` advertisements and fields, while an older page is reported locally as `incompatible-peer` after the bounded capability wait. Control and hello versions remain unchanged. Per-client crypto labels remain `p2ptransfer/v2` (v2 renamed namespace and changed derived keys/auth tokens/Merkle roots; regenerated vectors are checked by Go and JS). Incompatible changes to any layer require a version bump; vector changes regenerate and cross-check in Go and JS.
