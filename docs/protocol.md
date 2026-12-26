# P2PFT protocol v1

This is the normative description of what the browsers and relay implement. The fixed test vectors in `web/tests/vectors/protocol-vectors.json` are verified by both the JavaScript tests and an independent Go standard-library test (`internal/protocoltest`). Any protocol change requires a version bump and regenerated vectors.

## 1. Roles and link format

- **Host** (`h`): owns the files, creates a room, sends data.
- **Guest** (`g`): opens the link, receives data.
- **Relay**: untrusted WebSocket rendezvous/signaling service. It never receives file content, manifests, names, hashes, private keys, shared secrets, or the verification code.

Link: `https://<origin>/t/<roomId>#k=<hostPub>`

- `roomId`: 16 random bytes from a CSPRNG, encoded as 22-character unpadded base64url.
- `hostPub`: 65-byte uncompressed P-256 public key (`0x04 || X || Y`), unpadded base64url.
- The fragment is read locally and removed from the visible URL with `history.replaceState`; browsers do not send fragments to servers.
- The host generates one ephemeral identity per room. The guest generates one ephemeral identity per join. Private keys are non-extractable Web Crypto `CryptoKey`s and are never stored or transmitted.
- One pending guest per room; the room is sealed on acceptance and removed from the room table. Rejecting, a guest leaving before acceptance, or a timeout destroys the room and host key; the host creates a new key and room.

## 2. Cryptography

No algorithm negotiation: protocol version `1`, ECDH P-256, HKDF-SHA-256, AES-256-GCM, HMAC-SHA-256, SHA-256.

### 2.1 Transcript and shared secret

Let `L16(x)` be the 2-byte big-endian length of `x` followed by `x`; `roomId` is its 22 ASCII characters; public keys are 65 raw bytes.

```
Z              = ECDH(myPrivateKey, peerPublicKey)                  // 32-byte x-coordinate
T              = SHA-256("p2pft/v1/transcript" || 0x00 ||
                         L16(roomId) || L16(hostPub) || L16(guestPub))
```

Both parties validate that peer public keys are uncompressed P-256 points (Web Crypto import). The host derives only after a guest joins; the guest derives before joining.

All symmetric keys use HKDF-SHA-256 with `IKM = Z`, `salt = T`, and distinct UTF-8 `info` strings. Web Crypto performs extract+expand for each derivation:

```
info = "p2pft/v1/" || label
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

`m = HKDF(..., "p2pft/v1/sas", 16 bytes)`.

- Treat `m[0..4]` as a 40-bit big-endian integer, shift right by 4 bits to get 36 bits, and split into six 6-bit values from most to least significant. Each selects one symbol from the fixed 64-entry list below.
- Treat `m[8..15]` as a 64-bit big-endian integer; `digits = value mod 1,000,000`, zero-padded to six digits.
- Display `symbols[0..5]` and `digits[0..2] " " digits[3..5]` (for example `🍎 🏀 🍄 🥬 🍇 🍊  388 778`).

Symbols (index order 0–63):

```
🍎 🍊 🍋 🍉 🍇 🍓 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥕
🌽 🥔 🍄 🥬 🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮
🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🚗 🚕 🚌 🚑 🚒 🚜 🛴 🚲
🚂 🚁 🚀 🚤 🚢 🚦 ⚓ ⚽ 🏀 🏈 🎾 🏐 🎱 🎸 🎺 🎲
```

Both users MUST compare the full sequence out of band (the chat/call used to share the link), not through the website. The code has 56 bits of combined display entropy; a mismatching malicious relay causes different codes and cannot make both endpoints display the same code and complete authentication.

### 2.3 Transport authentication

A WebRTC `RTCPeerConnection` carries one ordered, reliable `RTCDataChannel` (`binaryType = "arraybuffer"`). DTLS is not trusted for application identity.

On channel open, the host sends one text message: `p2pft1:hello:<b64url(transportId)>` where `transportId` is 16 random bytes generated with the transport. The guest rejects duplicates, malformed values, binary frames before HELLO, or HELLO on a guest-to-host path.

Both sides derive control keys and send this as control counter 0:

```
{"t":"auth","token":"<base64url>"}    // 32-byte HMAC-SHA256 output
token = HMAC-SHA256(K_confirm_role,
          "p2pft/v1/auth" || 0x00 || role || 0x00 || T || transportId)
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
| `manifest` | h→g | `files:[{id,name,size,root}]`; 1–32 files, ids 1..32 unique, canonical sanitized names ≤200 UTF-8 bytes, safe-integer sizes, base64url 32-byte Merkle roots |
| `manifest_ok` | g→h | Guest accepts the manifest; only valid once |
| `ack` | g→h | `fileId, epoch, next, bytes`; all committed records < next; bytes appended to current file |
| `file_done` | g→h | `fileId, epoch`; sent after END verified and persisted |
| `resume_state` | g→h | `accepted` boolean, `files:[{id,verified,bytes,epoch}]`; on later transports or after `resume_please`. When `accepted=false`, files must be empty; host re-sends `manifest` |
| `paused` | h→g | Host drained all sent records and is paused |
| `resume_please` | h→g | Ask guest for fresh epochs and committed positions |
| `decline` | g→h | Guest declines manifest; terminal |
| `bye` | both | Graceful local end; terminal |
| `abort` | both | `code`; fatal protocol error; terminal |

A control message with unknown type, missing/extra keys, invalid values, or out-of-order state is a protocol error. On protocol/authentication failure the receiver closes locally and does not accept partial files.

## 3. Transfer and resume

### 3.1 Manifest and consent

After authentication on the first transport, the host sends its manifest (all fields are encrypted). The guest validates it and displays names/sizes. No data is sent until the guest accepts (`manifest_ok`). The host does not process transfer progress before acceptance.

### 3.2 File streaming

- Files are sent sequentially in manifest order, each in its own epoch key. The guest sends `ack` every 8 records and after END. The host keeps at most 64 unacknowledged records in flight (about 1 MiB) and never reuses a counter within an epoch key.
- The host constructs a plan per file attempt: remaining data records, random NOISE count, then END. NOISE positions are random among non-END slots. The initial `remaining = size - committedBytes`.
- Padding mode selected by the host: `balanced` (extra 0–10% of remaining bytes), `strong` (0–25% if remaining ≤64 MiB, otherwise 0–15%), `off` (0 NOISE). Extra is capped at 128 MiB per attempt. Extra is chosen uniformly with a CSPRNG fraction and converted to NOISE records; at least one NOISE record is added for non-off modes. After resume, the remaining size is used again, so overhead is chosen per attempt. The guest accepts at most `ceil(remaining/16343) + maxDecoys(remaining) + 3` records per epoch, where `maxDecoys` uses the 25% bound (+4 slack), bounding memory/DoS.
- Receiver: expected active file is the first unverified file in manifest order. Frame fileId, epoch, and counter must match; otherwise protocol error. DATA chunks are appended; NOISE discarded; END requires committed bytes == size. The receiver computes the Merkle root incrementally as bytes arrive and compares it with the manifest root before marking the file verified. Only then are `ack` and `file_done` sent, and the verified `Blob` becomes available for saving.
- Sender marks the file complete on `file_done`; on the last file both sides enter complete state. File bytes are never rendered; downloads use `application/octet-stream` and `<a download>`.

### 3.3 Merkle root

- Leaf size 1 MiB. For leaf index `i` (u64 BE), byte length `n` (u64 BE): `SHA-256("p2pft/v1/merkle-leaf" || 0x00 || i || n || leafBytes)`.
- Internal node: `SHA-256("p2pft/v1/merkle-node" || 0x00 || left || right)`. With an odd node count at a level, the final node is promoted unchanged to the next level.
- Empty file: `SHA-256("p2pft/v1/merkle-empty" || 0x00)`.

The receiver accumulates leaves while decrypting, so verification does not re-read a large multi-part Blob.

### 3.4 Pause, transport failure, and resume

- **Pause (host):** stop starting new records; wait until every sent record is acknowledged (or the transport dies). Send `paused`. Guest keeps committed bytes and handles. Resume sends `resume_please`; each side derives the next epoch key.
- **Transport failure:** either side tears down the local `RTCPeerConnection`; committed state stays in memory. The host signals readiness via the relay (reconnecting with its HMAC ticket if needed), and creates a new offer. New connections have fresh transportId, control keys, and auth. The guest answers the offer.
- **Every later authenticated transport:** guest increments `epoch` for every unverified file, resets its expected record counter, and sends `resume_state` with committed bytes and verified flags. Host validates (same file order, bytes ≤ size, verified ⇒ bytes == size), adopts epochs, skips verified files, and starts each unverified file at its committed byte offset under the announced epoch key. Host also increments epoch locally only from the guest's authenticated state; nonces never repeat.
- If the guest has not accepted the manifest, `resume_state` has `accepted=false` and empty files; host re-sends the manifest.
- A page reload destroys all in-memory keys and state; resume is impossible. The app shows a terminal error; a new link is required.
- Signaling discovery: after a sealed session, the relay issues HMAC tickets. Reconnecting uses `resume` + ticket. `resumed` tells the reconnecting side whether its peer is online; the already-online peer receives `peer_online`. Signal messages are not queued while a peer is offline (`error code=peer_offline`); clients re-offer when both are online. Guest may send `{ "t":"request_offer" }` inside signal data when it lacks a transport; host re-offers.

## 4. Relay WebSocket protocol

Endpoint `/ws`; JSON text messages only; no compression; inbound message limit 70 KiB; read limit enforced; server pings every 25 s; bounded send queue (64 messages, slow clients closed). Origin must be in `P2PFT_PUBLIC_ORIGINS` or equal the request Host. Requests before session establishment have 20 s to bind; cleanup runs every 200 ms.

Client→server (strict JSON, no unknown fields):

| type | fields | notes |
|---|---|---|
| `create` | `v:1` | Host only. Rate-limited. Creates 128-bit room ID (16 random bytes). |
| `join` | `v:1`, `room`, `pub` | Guest only. `pub` must be canonical base64url of 65 bytes starting `0x04` (structural check only). Room must be waiting. Locks the room to one pending guest. |
| `decision` | `accept:boolean` | Host with pending guest only. `true` seals the room and creates a session for both; `false` closes both with `rejected`. |
| `signal` | `data:string` ≤64 KiB, non-empty | Session connections only. Relayed unchanged to the other role, or `error peer_offline`. |
| `resume` | `ticket` | Unbound connections only. Verifies HMAC ticket, rebinds role (replacing any prior connection for that role), recreates stateless session routing after a relay restart. |

Server→client:

- `created {room, expiresIn}`
- `waiting` (to guest after join)
- `request {pub}` (to host when a guest is pending)
- `accepted {session, ticket, expiresIn}` (to both on accept)
- `signal {data}`
- `resumed {session, peerOnline?, expiresIn}`
- `peer_online`, `peer_offline`
- `error {code}` (`peer_offline` only today)
- final `closed {reason}` followed by WebSocket close. Reasons: `unavailable`, `rejected`, `host_left`, `guest_left`, `expired`, `pending_timeout`, `rate_limited`, `busy`, `invalid_ticket`, `bad_message`, `internal`. Unknown/invalid rooms all yield the same `unavailable` response.

Tickets: `base64url(JSON{sid,role,exp}) || "." || base64url(HMAC-SHA256(secret, body))`. They are not bearer access to files (files never traverse the relay) and expire with the session. If the relay restarts without the same `P2PFT_SESSION_SECRET`, outstanding tickets are invalid and active signaling cannot reconnect; existing direct WebRTC channels are unaffected.

Lifecycle details:

- Waiting room expires at `RoomTTL`; pending decision must complete within `min(PendingTTL, remaining room TTL)`. Expiry closes room/guest and host must create a fresh room/key.
- Host disconnect in waiting/pending closes the room; pending guest gets `host_left`. Pending guest disconnect notifies host `guest_left`.
- Sealed sessions survive either side disconnecting; the peer is notified `peer_offline`. When both are offline, session routing is dropped; tickets can recreate it until expiry.
- Session expiry sends `closed {reason:"expired"}` to online peers.
- `P2PFT_TRUST_PROXY=true` is required to honor `X-Forwarded-For` for rate limiting; otherwise the socket peer address is used.
- Rate limits: host room creation 30/min burst 10; guest joins 60/min burst 30 (per IP). Limits: `MaxRooms`, `MaxConnections`.

Relay logs contain warnings/errors about process state only; connection identifiers, public keys, tickets, SDP/ICE, and IP addresses are never logged by the application.

## 5. Limits and versioning

- Files per manifest: 1–32; sanitized name ≤200 UTF-8 bytes; file size is a JSON safe integer (0 to 2^53−1).
- Control JSON ≤65,532 bytes; data frame fixed 16,384 bytes; record window 64; ACK interval 8.
- Metadata inspection limit: 256 MiB per file; files above or unsupported formats are sent only after explicit confirmation (or explicit Keep-all).
- All time/count integers are validated as finite safe integers in the listed ranges; invalid values fail the session.
- Protocol version mismatch is not negotiable. The version byte and versioned labels must change if incompatible semantics are introduced; existing test vectors must be regenerated and the version bumped.
