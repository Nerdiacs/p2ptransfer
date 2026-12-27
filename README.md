# P2PTransfer - private peer-to-peer file transfer

P2PTransfer is a self-hostable browser tool for sending files directly between one host browser and as many as 20 approved clients. The Go relay only helps browsers meet; files, filenames, metadata and keys never touch the server. The UI is a dependency-free JavaScript app with a dark XP-inspired theme and a lightweight background: a locally seeded decorative animation on the landing page and an aggregate-transfer-driven scene in the app.

## What it does

- Host drops files anywhere and duplicates are skipped locally by content hash. Every new `/send` visit shows a direct-connection disclaimer: drops and sharing need acknowledgement/acceptance, while the invite link appears immediately.
- The invite link puts an ephemeral P-256 host public key in the URL fragment. The room stays active while the host tab/socket is open and accepts <=20 pending+accepted clients; host close removes all relay state.
- Each client uses a fresh ephemeral keypair and compares a unique six-symbol + six-digit code with the host out of band. The host approves every client separately.
- Approved clients each get an independent direct WebRTC DataChannel with authenticated AES-256-GCM records. New files appear with their name and size but send no bytes until the receiver clicks Download for that row; the receiver verifies whole-file Merkle roots before exposing files. Pause/resume, manifest updates, transport loss and guest reconnect resume only the files already requested, from committed bytes with fresh epoch keys.
- Metadata stripping is local and on by default with per-file/global controls; formats are content-detected, unsupported/oversized files need explicit confirmation, and choices lock on acceptance. Padding mode comes only from `P2PTRANSFER_PADDING_MODE`.
- English/German UI, browser locale detection, optional operator legal pages, landing completed/live counters, and plain-language connection copy without STUN/TURN/relay jargon.

Read [docs/threat-model.md](docs/threat-model.md) for honest limits: no accounts/cookies/tracking/upload; P2P exposes IPs, server/STUN see signaling metadata, WebRTC is not Tor-safe, and a malicious publisher of served JavaScript can compromise any web app.

## Quick start

Requires **GNU Make and Docker** (no local Go/Node/browser needed).

```sh
make            # print this help
make release    # minified web assets + static binary into dist/release
make dev        # readable dev assets + static binary into dist/dev
make icons      # regenerate favicon/app icons from assets/logo_fullsize.png
make run        # hot-reloading dev server on http://localhost:8080
make test       # Go + tool + JS unit tests in parallel containers
make e2e        # parallel Playwright browser tests
make check      # docs guard + unit tests + e2e
make clean      # removes dist/ and local test output
```

`make build` reads the version from root `VERSION`, runs `make release` and packages the static, stripped binary into a scratch-based, numeric non-root image for read-only root filesystems. It contains no shell, package manager, libc or writable files. `make run` runs read-only/non-root with only `dist/` writable: `tools/dev` watches sources, rebuilds dev assets/server, restarts after successful builds and refreshes tabs through a dev-only reload endpoint. Failed builds keep the previous server; reload code exists only with `-tags dev`. A refresh ends the in-memory session; use `make release`/`make build` for production testing.

Local demo with plain Docker:

```sh
make release
docker build -f docker/Dockerfile -t p2ptransfer:local .
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=1m \
  -p 8080:8080 -p 3478:3478/udp \
  -e P2PTRANSFER_PUBLIC_ORIGINS=http://localhost:8080,http://127.0.0.1:8080 \
  -e P2PTRANSFER_STUN_URL=stun:localhost:3478 p2ptransfer:local
```

Release deployments can use [docker/compose.yaml](docker/compose.yaml) (GHCR `:latest` image by default):

```sh
cp docker/.env.example docker/.env
# Edit docker/.env for the deployment and set a persistent session secret.
docker compose --env-file docker/.env -f docker/compose.yaml up -d
```

The example binds HTTP to `127.0.0.1:8080` for a local TLS proxy. [docker/nginx.example.conf](docker/nginx.example.conf) terminates TLS, redirects HTTP, forwards WebSocket upgrades and overwrites `X-Forwarded-For`; replace its example hostname and certificate paths before installing it. Published releases and images are described in [docs/releasing.md](docs/releasing.md).

Open `http://localhost:8080/send`, add files and share the link. Without `P2PTRANSFER_STUN_URL`, built-in STUN is off and browsers use host candidates (works on localhost/LAN). For Internet deployments set the public STUN URL, publish UDP 3478 and allow it in the firewall; the binary binds UDP 3478 internally (map a different external port and name it in the URL). The HTTP/TLS proxy does not carry STUN. There is no TURN fallback: blocked direct hole punching cannot start a transfer.

## Configuration

All settings are env vars; defaults are safe for local use.

| Variable | Default | Meaning |
|---|---|---|
| `P2PTRANSFER_LISTEN` | `:8080` | Listen address. |
| `P2PTRANSFER_PUBLIC_ORIGINS` | empty (same Host allowed) | Comma-separated origins allowed for WebSocket upgrades; exact scheme+host(+port), no path. |
| `P2PTRANSFER_TLS_CERT`, `P2PTRANSFER_TLS_KEY` | empty | Optional PEM files for direct TLS (both or neither); otherwise terminate TLS in front. HSTS only on TLS. |
| `P2PTRANSFER_STUN_URL` | empty (disabled) | Public URL of built-in STUN Binding service, e.g. `stun:transfer.example.org:3478`. One `stun:` URI (DNS, IPv4 or bracketed IPv6, optional port); rejects `stuns:`, TURN, credentials, path/query/fragment. Binding-only UDP 3478; no file relay. |
| `P2PTRANSFER_SESSION_SECRET` | random per start | 32 bytes unpadded base64url for guest resume tickets (live sessions only; never recreate state). Generate: `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`. |
| `P2PTRANSFER_PENDING_TTL` | `2m` | Time host has to accept/reject a pending client. |
| `P2PTRANSFER_SESSION_TTL` | `12h` | Guest resume-ticket lifetime; does not expire active sessions or the host link. |
| `P2PTRANSFER_MAX_ROOMS`, `P2PTRANSFER_MAX_CONNECTIONS` | `5000`, `10000` | Global in-memory limits. |
| `P2PTRANSFER_PADDING_MODE` | `balanced` | Padding via `/api/config`: `disabled` (block alignment only), `balanced` (0-10% extra), `strong` (<=25% up to 64 MiB, else 0-15%). Invalid fails startup; not in browser UI. |
| `P2PTRANSFER_TRUST_PROXY` | `false` | `true` only behind a proxy overwriting `X-Forwarded-For`; used only for per-IP rate limiting. |
| `P2PTRANSFER_LEGAL_DIR` | empty | Optional dir with `privacy.en.txt`, `privacy.de.txt`, `imprint.en.txt`, `imprint.de.txt`; non-empty files enable localized legal pages/footer links. |
| `P2PTRANSFER_STATS_FILE` | `<temp>/p2ptransfer-stats` | Single aggregate completed-transfer counter (decimal uint64, mode `0600`, atomic writes). Empty disables stats/landing counters. Reported once per accepted session after verification; stores no names/counts/ids. Live count is in memory. Unavailable path warns and disables stats. |

### Production checklist

- Serve over HTTPS (TLS proxy or cert/key vars); Web Crypto requires a secure context. [docker/nginx.example.conf](docker/nginx.example.conf) is a starting template for a host nginx proxy.
- Set `P2PTRANSFER_PUBLIC_ORIGINS` to exact HTTPS origin(s). Enable `P2PTRANSFER_TRUST_PROXY` only when the HTTP port is loopback-only and the proxy overwrites incoming `X-Forwarded-For`, as the nginx template does.
- Set a stable random `P2PTRANSFER_SESSION_SECRET`; relay state is never restored after restart.
- Configure `P2PTRANSFER_STUN_URL` and publish UDP 3478/firewall for cross-NAT connectivity; no TURN fallback.
- Supply legal pages if required; landing/privacy copy discloses what the relay sees.
- Point `P2PTRANSFER_STATS_FILE` to a writable persistent volume for durable counts (or empty to disable). One integer only: not unique users, inflatable by scripted hosts; delete to reset.
- Keep container non-root/read-only/no-capabilities, disable/redact room URL access logs (`/receive/...`), publish reproducible builds.
- Do not advertise Tor anonymity; Tor Browser cannot safely tunnel WebRTC UDP.

## How it works

- **Handshake/auth:** ephemeral ECDH P-256, transcript hash, HKDF-SHA-256 keys, 56-bit emoji+digit SAS compared out of band. Each WebRTC transport uses a random `transportId`, fresh directional AES-GCM control keys and HMAC `auth` before manifest/data.
- **Transfer:** encrypted manifest and guest consent (empty list allowed); sequential files in fixed 16 KiB frames, private counters, ACK every 8 records, 64-record window, random NOISE/padding inside ciphertext. Limits: <=32 files/snapshot, <=256 GiB/file, <=512 GiB/manifest plus control/signaling bounds. Receiver verifies size and streaming Merkle root before exposing files. Hosts can add/remove files during a session via encrypted versioned `manifest_update` snapshots with monotonic ids; removal discards partial data. Pause, update or transport loss advances each unverified file's epoch/key.
- **Relay:** in-memory rooms owned by one persistent host socket, <=20 slots, strict JSON schemas, Origin checks, rate limits, bounded queues, no payload logs, no room TTL while attached. Host close/disconnect deletes all room state; guest-only resume tickets never recreate state. Only the aggregate completed counter persists; live count derives from hub state.
- **STUN:** optional built-in UDP service answers Binding requests with observed address only; no TURN/allocation/forwarding/credentials/file traffic; direct ICE must succeed.

Normative details: [docs/protocol.md](docs/protocol.md); metadata: [docs/metadata-stripping.md](docs/metadata-stripping.md).

## Metadata stripping

Local stripping is on by default. Pending supported files show a **Strip Metadata** boolean that locks on acceptance; accepted rows show preview, **Metadata** and **Remove**. A global checkbox beside **Accept all** sets pending eligible files/new-file defaults and shows a mixed state for overrides. Analysis/rewrite runs in a Worker and never modifies the source.

- Images: JPEG, PNG, WebP, GIF, TIFF/DNG, HEIF/AVIF. Audio/media: MP3, WAV/RF64, AIFF/AIFC, FLAC, OGG (Vorbis/Opus/Theora/FLAC), progressive MP4/M4A, Matroska/WebM, AVI.
- Detection uses magic bytes/brands, not extensions; mismatch is noted but content decides. Stripping removes recognized descriptive metadata and rebuilds containers so removed bytes are gone; decode/display-critical data (ICC, orientation, codecs, payloads) is retained.
- Malformed/unsupported layouts fail closed. Supported malformed files offer **Share original without stripping** or Deny; unsupported files and files >256 MiB show no toggle and need explicit **Send unchanged**. Unlisted formats are uninspected.

## Repository and dependencies

```text
assets*.go                 embed selector: dist/release/web default, dist/dev/web with -tags dev
cmd/p2ptransfer/           process entrypoint
internal/approute/         shared /receive/<room> path helper
internal/config/           env parsing/validation (single source of settings)
internal/stun/             optional built-in UDP STUN Binding service
internal/signaling/        in-memory multi-client rooms/sessions, WebSocket handler, guest tickets, rate limits
internal/stats/            optional aggregate completed-transfer counter file
internal/webapp/           embedded assets, headers/CSP, config/stats API, optional legal pages
internal/devserver/        dev-only live-reload wrapper (release stub)
internal/protocoltest/     independent Go stdlib verification of JS protocol vectors
web/                       source HTML + frontend source + tests
web/src/{core,protocol,net,strip,workers,app,i18n,bg,pwa,preview,staging}/
web/tests/                 Node tests + deterministic protocol vectors
tools/{minify,icons,dev}/  build-time Go modules (esbuild bundler, icon generator, dev supervisor)
tools/release/             stdlib-only GitHub release and GHCR retention helper
docker/                    production, dev and E2E Dockerfiles, build ignores, example Compose file
.github/workflows/         VERSION-triggered release workflow
e2e/                       Playwright tests and legal fixtures
VERSION                    single source for the release and image version
docs/                      protocol, threat model, metadata stripping, copy style, releasing
dist/                      generated release/dev output (git-ignored)
```

- **Go runtime:** `github.com/coder/websocket` **v1.8.17** only (direct and transitive count: one); everything else stdlib.
- **Build tools:** esbuild **v0.28.2** in `tools/minify` (separate module), plus stdlib `tools/{icons,dev,release}`. **Tests:** Node test runner, `@playwright/test` **1.66.1**; no test package in runtime image.
- **Frontend runtime:** zero packages; in-repo CSS design system and local system fonts.

`dist/` is git-ignored. `make release` writes minified content-hashed assets + binary into `dist/release/`; `make dev` writes readable variants into `dist/dev/`. Go embeds `dist/release/web` by default and `dist/dev/web` with `-tags dev`. Before direct Go commands, build assets with `cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web` (or `-mode dev -out ../../dist/dev/web`).

Every feature folder has an `AGENTS.md` with purpose, files, invariants, tests and doc-update rules. Read root [AGENTS.md](AGENTS.md) and [SECURITY.md](SECURITY.md) before contributing.

## Testing

- `make test`: release assets, root `go test -race ./...`, `-tags dev` devserver tests, `go test ./...` in `tools/{minify,icons,dev,release}`, and `node --test web/tests/*.test.mjs`; parallel across `JOBS` cores (`make test JOBS=4` overrides).
- `make e2e`: real Chromium/WebRTC/Web Crypto tests parallel across `E2E_WORKERS` (default `JOBS`); each worker gets an isolated relay on `127.0.0.1:<P2PTRANSFER_E2E_PORT + workerIndex>` (base 18181), fresh buckets, temp stats file and process-group teardown. Covers landing/legal/stats/PWA, disclaimer/key setup, empty-manifest/multi-client flows, metadata, manifest updates, relay secrecy, pause/resume/transport loss, tampered keys, preview/save, dialogs, responsive geometry and background.
- `make check-docs`: verifies `SECURITY.md` and every tracked feature folder's `AGENTS.md` exist non-empty.

Without Docker: build release assets, run `go test -race ./...`, tool tests and `cd web && node --test tests/*.test.mjs`; E2E needs Node 26, Go 1.27.3, Chromium and `npx playwright test` from `e2e/`. Dev build: `-mode dev -out ../../dist/dev/web`, `go build -tags dev ./cmd/p2ptransfer`. Direct commands: [AGENTS.md](AGENTS.md).

## Known limitations

See [docs/threat-model.md](docs/threat-model.md): no Tor/anonymity; no post-quantum confidentiality; reload loses keys/resume; large files depend on browser storage; <=256 GiB/file and <=512 GiB/manifest; only supported metadata formats inspected; no folder/archive transfers; no mobile background guarantee; traffic volume/timing observable; host must compare code out of band; WebRTC may fail without STUN or behind blocking firewalls (no server relay).
