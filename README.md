# P2PTransfer - private peer-to-peer file transfer

P2PTransfer is a small, self-hostable web tool for sending files directly from one browser to as many as 20 approved clients. The Go relay only helps the browsers meet; files, filenames, metadata and decryption keys never touch the server. The UI is a hand-written, dependency-free JavaScript app with a dark XP-inspired theme and a lightweight abstract background that responds to aggregate transfer activity.

## What it does

- Drop files anywhere in the host browser; they stay in that tab. Duplicate files are detected locally by content hash and skipped, even if renamed or re-added with another strip choice; removing an entry allows adding it again. A direct-connection disclaimer is shown before every new send visit; file drops are blocked with an "Acknowledge first" warning until it is accepted, and every added file must be accepted (individually or via Accept all) before it is shared. The invite link is created immediately after the disclaimer (not gated on file acceptance). The Clients panel is visible on every host page after the disclaimer, with compact rows, deterministic two-word client names shared with each guest, and per-client progress bars at the bottom of each row. The guest sees the same full-window files layout without the client panel, including its own name and per-file progress bars. On desktop, the XP window keeps its viewport margins and 16:9 frame while its interior uses the full available width with responsive main/client columns; the link/action slots and file/client panes keep fixed positions, do not scroll the page, and paginate lists using available height; phones/tablets use a full-window layout with normal vertical scrolling.
- Get one invite link whose URL fragment pins an ephemeral P-256 host public key. The link stays active while the host tab/socket stays open and accepts up to 20 pending+accepted clients; closing the host page/session removes all room, client and session state from the relay.
- Each client generates its own single-use keypair and compares a distinct six-symbol + six-digit verification code with the host out of band. The host approves every client separately.
- After both sides consent, an independent direct WebRTC DataChannel per client carries fixed-size AES-256-GCM records. Each client verifies every file's Merkle root before saving it. The client file list shows a green Save button once verified; after a save it becomes a persistent grey Saved button that still allows another download while the verified file remains cached.
- Metadata is stripped locally by default with one on/off control per file and a global all-files control next to Accept all. Pending rows show Strip Metadata, Metadata, Accept and Deny; accepted rows show Preview, Metadata and Remove with no status badge. Supported image, audio and media formats are detected by content; unsupported files are sent unchanged only after explicit confirmation. Accepted metadata choices stay locked.
- Size padding is configured by the operator through `P2PTRANSFER_PADDING_MODE` (`disabled`, `balanced`, or `strong`); it is not exposed in the browser UI.
- Pause/resume and transport/relay hiccups recover from committed bytes with fresh epoch keys while both tabs stay open. The host can pause one client or toggle all clients with one button whose label changes between Pause all and Resume all. The client list keeps disconnected clients greyed out until removed.
- Connection copy avoids STUN/TURN/relay jargon: the UI explains that the P2PTransfer server only helps browsers find each other and open a direct connection through firewalls, and never receives or transfers file data. If a firewall blocks the direct connection, the transfer cannot start.
- English and German UI, browser-locale detection, optional operator-supplied privacy/imprint pages.

Read [docs/threat-model.md](docs/threat-model.md) for what is and is not protected. In short: no accounts, no cookies/tracking, no file upload; P2P exposes IP addresses, the server/STUN can observe signaling metadata, WebRTC is not Tor-safe, and a malicious publisher of the served JavaScript can compromise any web app.

## Quick start

Requirements on your machine: **GNU Make and Docker**. No Go, Node or browser installation is needed.

```sh
make            # prints help, then builds dist/release and the production image with Docker
make release    # builds minified web assets + static binary into dist/release
make dev        # builds readable dev assets + static binary into dist/dev
make icons      # regenerates favicon/app icons from assets/logo_fullsize.png
make run        # hot-reloading dev server on http://localhost:8080
make test       # Go + tool + JS unit tests in parallel containers
make e2e        # parallel browser end-to-end tests in the Playwright container
make check      # docs guard + unit tests + e2e
make clean      # removes dist/ and local test output
```

`make help` lists all targets. Bare `make` is `all: help build`, exactly as requested. `make build` runs `make release`, writes `dist/release/web` and `dist/release/p2ptransfer`, then packages that static binary into a distroless, non-root runtime image that works with a read-only root filesystem. `make dev` builds the readable dev assets and static binary into `dist/dev/`.

`make run` starts the hot-reloading development server in a read-only, non-root container. The checkout is mounted read-only and only the git-ignored `dist/` directory is writable. A small supervisor polls Go and frontend sources, rebuilds the dev assets with `tools/minify` and the server with `-tags dev`, restarts it after a successful build, and refreshes open browser tabs through a dev-only reload endpoint. Failed frontend or Go builds print the error and keep the previous server running; the next save retries. The reload endpoint and script are compiled only with `-tags dev` and are absent from release binaries. A browser refresh ends the active in-memory transfer session, just like a normal page reload. Use `make release`/`make build` to test the production asset and container path.

For a local demo using plain Docker commands:

```sh
make release
docker build -t p2ptransfer:local .
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,size=16m \
  -p 8080:8080 -p 3478:3478/udp \
  -e P2PTRANSFER_PUBLIC_ORIGINS=http://localhost:8080,http://127.0.0.1:8080 \
  -e P2PTRANSFER_STUN_URL=stun:localhost:3478 p2ptransfer:local
```

Open a host tab at `http://localhost:8080/send`, add files, and share the invite link with one or more client tabs/browsers. Without `P2PTRANSFER_STUN_URL` the built-in STUN service stays off and browsers connect using host candidates; this works on localhost/LAN. For transfers across NATs verify the built-in service (below). Files are never relayed through a server; if direct hole punching fails, the transfer cannot start.

For an Internet-facing deployment, set `P2PTRANSFER_STUN_URL` to the public hostname and UDP port, publish UDP 3478, and allow it in the host/cloud firewall. The binary always binds UDP 3478 inside the process; a different external port can be mapped to it and named in the URL. The HTTP/TLS reverse proxy does not carry STUN.

## Configuration

All settings are environment variables. Defaults are safe for local evaluation.

| Variable | Default | Meaning |
|---|---|---|
| `P2PTRANSFER_LISTEN` | `:8080` | Listen address. |
| `P2PTRANSFER_PUBLIC_ORIGINS` | empty (same Host allowed) | Comma-separated browser origins allowed for WebSocket upgrades, e.g. `https://send.example.org`. Use exact scheme+host(+port), no path. |
| `P2PTRANSFER_TLS_CERT`, `P2PTRANSFER_TLS_KEY` | empty | Optional PEM files to serve TLS directly (both or neither). Otherwise terminate TLS in front. HSTS is emitted only for TLS requests. |
| `P2PTRANSFER_STUN_URL` | empty (built-in STUN disabled) | Public URL of the built-in STUN Binding service, e.g. `stun:transfer.example.org:3478`; UDP port 3478 is bound inside the process. Accepts one `stun:` URI with a DNS name, IPv4 address, or bracketed IPv6 address and optional port. `stuns:`, TURN URLs, credentials, paths, queries, and fragments are rejected. The service answers Binding requests only and cannot relay file data. |
| `P2PTRANSFER_SESSION_SECRET` | random per start | 32 bytes as unpadded base64url for signing guest resume tickets. Tickets authorize only existing live sessions and never recreate state after relay restart or host close. Generate with `openssl rand -base64 43 | tr '+/' '-_' | tr -d '='`. |
| `P2PTRANSFER_PENDING_TTL` | `2m` | Time the host has to accept/reject a pending client request. |
| `P2PTRANSFER_SESSION_TTL` | `12h` | Guest resume-ticket lifetime. It does not expire active sessions or the host's invite link. |
| `P2PTRANSFER_MAX_ROOMS`, `P2PTRANSFER_MAX_CONNECTIONS` | `5000`, `10000` | Global in-memory limits. |
| `P2PTRANSFER_PADDING_MODE` | `balanced` | Traffic padding profile sent to clients through `/api/config`: `disabled` (block alignment only), `balanced` (0-10% extra), or `strong` (up to 25% for files up to 64 MiB, otherwise 0-15%). Invalid values fail startup. Not exposed in the browser UI. |
| `P2PTRANSFER_TRUST_PROXY` | `false` | Set `true` only behind a proxy that overwrites `X-Forwarded-For`; used solely for per-IP rate limiting. |
| `P2PTRANSFER_LEGAL_DIR` | empty | Optional directory with `privacy.en.txt`, `privacy.de.txt`, `imprint.en.txt`, `imprint.de.txt`. Non-empty files enable localized legal pages and footer links; empty/missing files are omitted. |
| `P2PTRANSFER_STATS_FILE` | `<temp>/p2ptransfer-stats` (e.g. `/tmp/p2ptransfer-stats`) | Path for the single aggregate completed-transfer counter (decimal uint64, mode `0600`, atomic writes). Set it to an empty string to disable stats and hide the landing counters. Completion is reported once per accepted client session after full verification; no file names, counts, or identifiers are stored. The landing also shows live accepted sessions derived in memory. If the path is unavailable, the relay logs a warning and continues with stats disabled. |

### Production checklist

- Serve over HTTPS (terminate at a reverse proxy or mount TLS cert/key). Web Crypto requires a secure context.
- Set `P2PTRANSFER_PUBLIC_ORIGINS` to the exact HTTPS origin(s). Keep `P2PTRANSFER_TRUST_PROXY` off unless your proxy strips incoming `X-Forwarded-For`.
- Set a stable random `P2PTRANSFER_SESSION_SECRET` for guest resume-ticket verification. Room/session state is never restored across relay restarts; the host starts a new room.
- Configure the built-in STUN service for firewall traversal by setting `P2PTRANSFER_STUN_URL` to the browser-facing hostname and UDP port, publishing UDP 3478, and allowing it through the firewall. There is no TURN relay fallback by design: file data never travels through a server, so transfers behind firewalls that block direct hole punching cannot start.
- Supply legal pages if your jurisdiction requires them. Landing and privacy copy disclose what the relay sees.
- The aggregate transfer counter is enabled by default at `<temp>/p2ptransfer-stats` (for example `/tmp/p2ptransfer-stats`). For durable counts across restarts/reboots, set `P2PTRANSFER_STATS_FILE` to a path on a writable persistent volume and mount its parent writable; set it to an empty string to disable stats. Only one integer is stored; deleting it intentionally resets the completed count. Values are not unique users and can be inflated by scripted hosts.
- Keep the container non-root/read-only/no-capabilities, disable access logging of room URLs (`/receive/...`) or redact paths, and publish reproducible builds.
- Do not advertise Tor anonymity. Tor Browser cannot safely tunnel WebRTC UDP; a Tor-safe mode would require an encrypted relay over an onion service (not implemented, not P2P).

## How it works

```text
Host browser                         Go relay                         Guest browser
┌──────────────────┐   WebSocket    ┌──────────────┐   WebSocket    ┌──────────────────┐
│ files + keys     │ ─────────────► │ rooms/tickets│ ─────────────► │ keys stay local  │
│ stay in this tab │ ◄───────────── │ SDP/ICE only │ ◄───────────── │                  │
└────────┬─────────┘                └──────────────┘                └─────────┬────────┘
         │          WebRTC DataChannel: E2E fixed-size records              │
         └───────────────────────────────────────────────────────────────────┘
```

- **Window and background:** the desktop application window is slightly transparent so the abstract background shows through. On full-viewport compact layouts the window becomes opaque and the background canvas is hidden and stops rendering, avoiding wasted CPU/GPU work.

- **Handshake:** ephemeral ECDH P-256, transcript hash, HKDF-SHA-256 keys, 56-bit emoji+digit SAS checked out of band.
- **Authentication:** every new WebRTC transport has a random `transportId`, fresh directional AES-GCM control keys, and HMAC `auth` frames before any manifest/data.
- **Transfer:** manifest encrypted, guest accepts, files sent sequentially in fixed 16 KiB frames with private counters, ACKs every 8 records, 64-record window, random NOISE decoys and random padding inside ciphertext. Manifests allow at most 32 files, 256 GiB per file and 512 GiB total; control traffic, signaling payloads and renegotiation attempts are bounded in both directions. Receiver verifies size + streaming Merkle root before exposing a download. The host can add or remove shared files while clients are connected; encrypted versioned `manifest_update` snapshots sync automatically, new files append with fresh monotonic ids, and removed files discard partial data (already downloaded guest copies stay in the client list without re-download).
- **Resume:** pause, manifest update, or transport loss increments each unverified file's epoch, deriving a new key; guest reports manifest revision, committed bytes and verified flags; transfer continues under fresh nonces after any revision gap is reconciled.
- **Relay:** room/session state is in-memory only; one persistent host socket owns a room with up to 20 client slots; strict JSON schemas; Origin checks; rate limits; bounded queues; no payload logs; no room TTL while the host stays attached; host close/disconnect deletes every room/client/session trace; guest-only resume tickets never recreate state. The aggregate completed-transfer counter is the only persisted value (`P2PTRANSFER_STATS_FILE`); the landing live-session count is derived from in-memory hub state.
- **STUN:** the optional built-in UDP service answers STUN Binding requests with the caller's observed address and supports no TURN methods, allocations, forwarding, credentials, or file traffic. Direct ICE connectivity must still succeed; there is no relay fallback.

Normative details are in [docs/protocol.md](docs/protocol.md). Metadata behavior is in [docs/metadata-stripping.md](docs/metadata-stripping.md).

## Metadata stripping

Metadata is stripped locally by default. The per-file boolean **Strip Metadata** is shown while a supported file is pending and stays locked internally when the host accepts the file; the accepted row then shows preview, **Metadata**, and **Remove**. A global **Strip Metadata (all files)** checkbox beside **Accept all** applies to all pending eligible files and becomes the default for newly added files; per-file overrides show a mixed state. Analysis and rewriting happen in a Worker and never touch the source file.

- Supported images: JPEG, PNG, WebP, GIF, TIFF/DNG family, HEIF/AVIF.
- Supported audio/media: MP3, WAV/RF64, AIFF/AIFC, FLAC, OGG (Vorbis/Opus/Theora/FLAC), progressive MP4/M4A, Matroska/WebM, AVI.
- Detection uses magic bytes/brands/subtypes, not file extensions. Extension mismatches are reported but content decides processing.
- Stripping removes all recognized descriptive metadata (dates, host/user names, device IDs, GPS, software/encoder, comments, tags, artwork, thumbnails, XMP/IPTC/EXIF containers) and rebuilds containers so removed bytes are gone. Display/decode-critical data such as ICC profiles, orientation, codec/stream structures and media payloads is retained.
- Malformed or unsupported layouts fail closed. Supported malformed files offer **Share original without stripping** or Deny; unsupported content and files over 256 MiB show no toggle and require explicit **Send unchanged** confirmation.
- Formats outside the list above are not inspected and are sent unchanged only after explicit confirmation.

## Repository map and dependencies

```text
assets*.go                 Go embed selector: dist/release/web by default, dist/dev/web with -tags dev
cmd/p2ptransfer/                 process entrypoint
internal/config/           env parsing/validation (single source of settings)
internal/stun/             optional built-in UDP STUN Binding service (no relay)
internal/signaling/        in-memory multi-client rooms/sessions, WebSocket handler, guest tickets, rate limits
internal/stats/            optional single aggregate completed-transfer counter file
internal/webapp/           embedded assets, headers/CSP, config API, optional legal pages
internal/devserver/        dev-only live-reload wrapper (stub in release builds)
internal/protocoltest/     independent Go stdlib verification of JS protocol vectors
web/                       source HTML + frontend source + tests
web/src/core/              encoding, crypto/handshake, frames, Merkle, manifests, padding
web/src/protocol/          SecureSession state machine (auth, manifest, transfer, resume)
web/src/net/               small WebSocket wrapper
web/src/strip/             content detection + image/audio/container metadata parsers and sanitizers
web/src/workers/           metadata analysis + Merkle worker
web/src/app/               host/guest controllers, DOM helpers, config, chrome, local metrics
web/src/i18n/              en/de dictionaries + locale detection
web/src/bg/                low-cost abstract flow-field background + pure scene mapping
web/tests/                 Node tests + deterministic protocol vectors
tools/minify/              esbuild-based bundler/minifier (separate Go module)
tools/dev/                 standard-library source watcher/rebuilder for `make run`
e2e/                       Playwright tests, legal fixtures, test Dockerfile
docs/                      protocol, threat model, metadata stripping
dist/                      generated release/ and dev/ build output (git-ignored)
```

Runtime/build dependencies are deliberately tiny:

- **Go runtime:** `github.com/coder/websocket` **v1.8.17** only (direct and transitive count: one; active release Dec 2026). Everything else is Go stdlib.
- **Build-time only:** `esbuild` **v0.28.2** in `tools/minify` (separate module so it never enters the server module graph).
- **Test-only:** Node test runner and `@playwright/test` **1.66.1** in `e2e/`; no test package ships in the runtime image.
- **Frontend runtime:** zero packages. No JS framework, no CSS framework, no crypto library, no i18n library, no WebRTC library. CSS is an in-repo design system. Fonts are local system fonts (Segoe UI/Tahoma/Verdana default, 18px root scale).

`dist/` is generated output and git-ignored. `make release` writes minified, content-hashed assets to `dist/release/web` and the static binary to `dist/release/p2ptransfer`; `make dev` writes the readable variant to `dist/dev/web` and `dist/dev/p2ptransfer`. Go embeds `dist/release/web` by default and `dist/dev/web` with `-tags dev` (via root `assets*.go`). Before running Go commands directly from a fresh checkout, build the matching assets with `cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web` (or `-mode dev -out ../../dist/dev/web` for the dev tag).

Every feature folder contains an `AGENTS.md` describing purpose, files, invariants and required doc updates. Read root [AGENTS.md](AGENTS.md) and [SECURITY.md](SECURITY.md) before contributing.

## Testing

- `make test`: runs release assets, root `go test -race ./...` (config, multi-client relay lifecycle/cleanup/tickets/rate limits, Origin checks, headers, legal pages, PWA manifest/icons, protocol vectors), `-tags dev` tests for the same-origin reload wrapper, `go test ./...` in `tools/minify`, `tools/icons` and `tools/dev`, and `node --test web/tests/*.test.mjs` (crypto, frames, Merkle, padding, filename sanitizer, manifest validation, metadata fixtures, i18n parity, install detection, UI metrics/scene mapping, client-name derivation, fixed vectors). Independent suites run simultaneously in separate containers, with Go `-p`/`-parallel` and Node `--test-concurrency` scaled to host cores via `JOBS` (override with `make test JOBS=4`); release assets build in parallel and root Go tests start as soon as they are ready. Safe Go tests opt into `t.Parallel()`; Node runs test files in parallel processes.
- `make e2e`: Playwright browser tests cover landing/i18n/legal pages/source link, landing aggregate completed/live stats with locale number formatting, PWA metadata and landing-only install hint, fresh-visit direct-connection disclaimer and blocked pre-acknowledgement file drop, instant invite link, file share acceptance/deny/Accept all and drop-anywhere, matching host/guest client names and guest file-list parity, host add/remove manifest updates during active transfers with automatic guest sync, mid-transfer removal, retained downloaded files without re-download and combined multi-client file progress plus reconnect reconciliation, XP close-confirmation dialog, stable desktop slots/pagination, framed responsive window geometry (centered margins on full-HD/4K, full viewport on tablet/phone), default stripping and relay-frame secrecy, per-file strip toggle, global all-files toggle and lock-on-accept with a persistent link, unsupported/malformed right-side actions, pause/resume + forced transport loss with hash equality, tampered client key (SAS mismatch + auth failure), deny/decline/invalid links, concurrent multi-client delivery, grey disconnected clients + slot removal, and a static low-cost landing background. Tests run real Chromium contexts with real WebRTC and Web Crypto, in parallel across host cores by default (`P2PTRANSFER_E2E_WORKERS`, or `E2E_WORKERS` for `make e2e`). Each Playwright worker starts its own isolated relay on `127.0.0.1:<P2PTRANSFER_E2E_PORT + workerIndex>` (base default 18181, so concurrent invocations can set a different base) with a fresh origin/rate-limit bucket, an isolated temporary stats file, and tears it down with its process group.
- `make check-docs`: ensures `SECURITY.md` and every tracked feature folder's `AGENTS.md` exist and are non-empty.

If Docker is not available in a development sandbox, first build the release assets with `cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web`, then run `go test -race ./...`, `cd tools/minify && go test ./...`, `node --test web/tests/*.test.mjs` from `web/`, and `cd e2e && npx playwright install chromium && npx playwright test` (Node 26, Go 1.27.3, Chromium deps required; local E2E uses `P2PTRANSFER_E2E_WORKERS` and `P2PTRANSFER_E2E_PORT` the same way). For a direct dev build, use `-mode dev -out ../../dist/dev/web`, then `go build -tags dev ./cmd/p2ptransfer` or `go run -tags dev ./cmd/p2ptransfer`; run `cd tools/dev && go test ./...` for the watcher tests. `make run` is the supported automatic-reload workflow.

## Known limitations

See [docs/threat-model.md](docs/threat-model.md). Highlights: no Tor/network anonymity; no post-quantum security; reload loses keys and resume; large files depend on browser memory; manifests cap each file at 256 GiB and the session manifest at 512 GiB; supported image/audio/media metadata is inspected; unsupported formats require explicit unchanged confirmation; no folder/archive transfers; no mobile background guarantee; traffic volume/timing remains observable; the host must actually compare the verification code out of band; WebRTC may fail without STUN or when firewalls block direct connections, and server-side file relay is intentionally unsupported.
