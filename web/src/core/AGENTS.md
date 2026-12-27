# web/src/core
Browser crypto/framing primitives; no DOM/UI imports. Normative spec: `docs/protocol.md`; fixed vectors: `web/tests/vectors/`.
- `encoding.js`: strict canonical base64url (`b64uDecode` returns null), UTF-8 fatal decode, concat, BE integer helpers, CSPRNG-chunked `randomBytes` (getRandomValues ≤65,536 B per call), hex.
- `crypto.js`: P-256 ECDH identities (private non-extractable, public raw 65 B), transcript hash, HKDF domain labels, HMAC confirm keys, SAS formatting (6 emoji + 6 digits), auth tokens, control/file key derivation. Algorithm suite fixed; no negotiation. Zero raw shared/derived bytes in `finally`. `CONFIRM` keys are HMAC `sign`+`verify`.
- `frames.js`: 22-byte header, fixed 16,384 B data frame (16,346 plaintext, max chunk 16,343), control buckets 256…65536, AES-256-GCM nonce `4×0||counter`, AAD `header||transcriptHash`, DATA/NOISE/END kinds. All decoders take expected counter/file/epoch and throw `ProtocolError`; authenticates before trusting length/type.
- `padding.js`: `decoyCount(mode, remaining, unit)` (balanced 0-10%, strong 0-25% ≤64 MiB else 0-15%, off 0; extra cap 128 MiB; min 1 when non-off), `maxDecoysForBytes` receiver bound (+4), CSPRNG `PadPool` refills in ≤65,536-byte chunks, `randomUnit`.
- `merkle.js`: 1 MiB leaves, domain-separated SHA-256, odd promotion, empty domain; one `MerkleAccumulator` backs `computeMerkleRootFromBytes` and Blob-streaming `computeMerkleRoot`; full aligned leaves hash zero-copy and all chunkings must produce the same root.
- `manifest.js`: canonical `sanitizeFilename`, `validateManifest` (exact keys, rev 1..2^32-1, 0-32 files, unique ids 1..2^32-1, canonical names ≤200 UTF-8 bytes, safe-integer sizes, 32-byte base64url roots), `validateManifestTransition`/`validateManifestUpdate` (strictly increasing rev, immutable surviving metadata, preserved relative order, fresh larger ids appended in order, at least one add/remove), and `validateFileStateEntry` for resume/update state entries.
- `errors.js`: `ProtocolError(message, code=message)` - code is the stable UI/abort string.
- Any constant change is a protocol change: update `docs/protocol.md`, JS+Go tests, regenerate vectors. Never add a JS crypto library.

- `limits.js`: single source for transport/signal/inbound queue/control/pause/memory limits and the maximum control frame size. Update docs/protocol.md and tests with any change.
