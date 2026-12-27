> **AI assistance:** This project is developed with the assistance of AI.

<p align="center">
  <img src="web/static/pwa/icon-192.png" width="144" height="144" alt="P2PTransfer logo">
</p>

<h1 align="center">P2PTransfer</h1>

<p align="center">
  <strong>Send files directly from one browser to another.</strong><br>
  Encrypted peer-to-peer transfers from a small relay you host yourself.
</p>

<p align="center">
  <a href="https://github.com/Nerdiacs/p2ptransfer/releases"><img src="https://img.shields.io/github/v/release/Nerdiacs/p2ptransfer?label=release" alt="Latest release"></a>
  <a href="https://github.com/Nerdiacs/p2ptransfer/pkgs/container/p2ptransfer"><img src="https://img.shields.io/badge/GHCR-p2ptransfer-2496ED?logo=docker&amp;logoColor=white" alt="Container image on GHCR"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Nerdiacs/p2ptransfer?label=license" alt="License"></a>
</p>

P2PTransfer sends files over an encrypted WebRTC DataChannel between browsers. The host opens a transfer, shares a link, approves each client, and keeps the page open while files are sent. The Go server serves the app and coordinates connections, but has no upload endpoint and does not receive file contents, names, manifests, hashes, private keys or verification codes.

One host can serve up to 20 approved clients at a time. Each client receives an independent copy of the files it selects.

## Features

- **End-to-end encryption.** File data, manifests and control messages are encrypted with AES-256-GCM using keys derived with HKDF-SHA-256 from ephemeral ECDH P-256 key pairs. Every client, WebRTC transport and file resume epoch has independent keys.
- **Verified peers and files.** Host and client compare a six-symbol and six-digit code out of band before the host approves the client. A recipient verifies each file's SHA-256 Merkle root before the file is offered for preview or saving.
- **Encrypted traffic padding.** Data travels in fixed 16 KiB encrypted records. Random bytes fill unused space, authenticated decoy records are mixed into transfers, and control messages are padded too. Names and contents are encrypted, and exact payload sizes are obscured within the configured padding limits. Padding uses a randomized extra-traffic budget: 0-10% in `balanced` and up to 25% with at most 64 MiB remaining or 15% above that in `strong`. The requested amount is rounded up to whole 16 KiB decoy records, and the cumulative budget is capped at 128 MiB per file. Padding does not hide transfer timing or total traffic volume.
- **Pause, resume and recovery.** Transfers can pause and continue from committed bytes. A dropped client can reconnect and resume, and the host can add or remove files during a session. Unverified files move to a new key epoch after pause, manifest changes or transport loss.
- **Local metadata stripping.** Supported images, audio and video can be stripped in the browser before sending. Unsupported content and files over 256 MiB are not inspected and require explicit confirmation to send unchanged. Source files are never modified.
- **Small, self-hosted deployment.** The server is a static Go binary with an embedded frontend and no database. Settings are environment variables, the optional built-in STUN service is Binding-only, and the scratch-based container image runs as non-root and supports a read-only filesystem.

## Quick start

### Docker

The published image is hosted on GHCR. It does not need an external STUN server for transfers between browsers on the same machine:

```sh
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=1m \
  -p 8080:8080 \
  -e P2PTRANSFER_PUBLIC_ORIGINS=http://localhost:8080 \
  ghcr.io/nerdiacs/p2ptransfer:latest
```

Open `http://localhost:8080/send`, add files and share the link.

For an Internet-facing deployment, use the example Compose file and set a persistent session secret:

```sh
cp docker/.env.example docker/.env
# In docker/.env: pin P2PTRANSFER_IMAGE to a version tag or digest,
# replace example.com, and set P2PTRANSFER_SESSION_SECRET.
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
docker compose --env-file docker/.env -f docker/compose.yaml up -d
```

The example binds HTTP to `127.0.0.1:8080` behind a TLS-terminating reverse proxy. [docker/nginx.example.conf](docker/nginx.example.conf) is a starting template that redirects HTTP, forwards WebSocket upgrades and overwrites `X-Forwarded-For`. Replace its hostname and certificate paths before using it. Pin the image by version or digest in production and read [docs/releasing.md](docs/releasing.md) for image tags, retention and upgrade behavior.

### Manual (native binary)

Releases ship as container images. To run the server without Docker, build it with Go 1.27 or newer:

```sh
(cd tools/minify && go run . -web ../../web -mode release -out ../../dist/release/web)
CGO_ENABLED=0 go build -trimpath -o dist/release/p2ptransfer ./cmd/p2ptransfer
P2PTRANSFER_PUBLIC_ORIGINS=http://localhost:8080 ./dist/release/p2ptransfer
```

For a public deployment, terminate TLS in front of the process or set `P2PTRANSFER_TLS_CERT` and `P2PTRANSFER_TLS_KEY`, and use the public HTTPS origin in `P2PTRANSFER_PUBLIC_ORIGINS`.

### Development

GNU Make and Docker provide the normal development workflow, with no local Go, Node or browser installation required:

```sh
make run   # hot-reloading development server on http://localhost:8080
make test  # Go, tool and JavaScript unit tests
make e2e   # browser end-to-end tests
make check # documentation checks, unit tests and end-to-end tests
```

`make run` rebuilds assets and the server after source changes and refreshes open tabs. A refresh ends the in-memory session. See [AGENTS.md](AGENTS.md) for direct Go and Node commands and [SECURITY.md](SECURITY.md) before contributing.

## Configuration

All runtime settings are environment variables. Defaults are intended for local use; review the production notes before exposing a deployment to the Internet.

### Network and public access

| Variable | Default | Purpose |
|---|---|---|
| `P2PTRANSFER_LISTEN` | `:8080` | HTTP listen address. When enabled, STUN always binds UDP `:3478`. |
| `P2PTRANSFER_PUBLIC_ORIGINS` | unset (same Host allowed) | Comma-separated browser-facing origins permitted for WebSocket upgrades, with exact scheme, host and optional port, and no path. Set this to the deployment's public origin. |
| `P2PTRANSFER_TLS_CERT`<br>`P2PTRANSFER_TLS_KEY` | unset | Paths to PEM certificate and key files for direct TLS. Set both or neither; otherwise terminate TLS in a reverse proxy. HSTS is sent only when TLS is active. |
| `P2PTRANSFER_STUN_URL` | unset (disabled) | Public `stun:` URL of the built-in UDP STUN Binding service, for example `stun:transfer.example.com:3478`. Without it, browsers use only direct host candidates. TURN, `stuns:`, credentials, paths and queries are not supported. |
| `P2PTRANSFER_TRUST_PROXY` | `false` | Honour `X-Forwarded-For` for per-IP rate limiting. Enable only when the HTTP listener is loopback-only and the proxy overwrites that header. |

### Sessions and limits

| Variable | Default | Purpose |
|---|---|---|
| `P2PTRANSFER_SESSION_SECRET` | random per start | 32 random bytes encoded as unpadded base64url, used to sign guest resume tickets. If unset, a random value is generated on each start. Sessions and tickets are tied to live relay state, which is not restored after a restart. |
| `P2PTRANSFER_PENDING_TTL` | `2m` | Time a host has to accept or reject a pending client. |
| `P2PTRANSFER_SESSION_TTL` | `12h` | Guest resume-ticket lifetime. It does not expire the host link or active sessions while the host stays open. |
| `P2PTRANSFER_MAX_ROOMS` | `5000` | Maximum number of in-memory rooms. |
| `P2PTRANSFER_MAX_CONNECTIONS` | `10000` | Maximum number of in-memory connections. |

### Privacy and storage

| Variable | Default | Purpose |
|---|---|---|
| `P2PTRANSFER_PADDING_MODE` | `balanced` | Traffic padding profile exposed to browsers: `disabled`, `balanced` or `strong`. Invalid values fail startup. |
| `P2PTRANSFER_LEGAL_DIR` | unset | Directory with optional operator-supplied `privacy.en.txt`, `privacy.de.txt`, `imprint.en.txt` and `imprint.de.txt`. Non-empty files enable localized legal pages and footer links. |
| `P2PTRANSFER_STATS_FILE` | `<temp>/p2ptransfer-stats` | Path for one persistent aggregate completed-transfer counter, stored as a decimal uint64 with mode `0600`. Set to an empty value to disable statistics and landing-page counters. An unwritable path disables statistics with a warning. |

### Production notes

- Serve over HTTPS. Web Crypto requires a secure context; plain HTTP is suitable only for localhost development.
- Set `P2PTRANSFER_PUBLIC_ORIGINS` to the exact public origin. Enable `P2PTRANSFER_TRUST_PROXY` only behind a loopback-only proxy that overwrites `X-Forwarded-For`.
- Set a stable random `P2PTRANSFER_SESSION_SECRET`. Relay state is kept in memory and is never restored after a restart.
- To connect across NATs, configure `P2PTRANSFER_STUN_URL`, publish UDP 3478 and allow it through the firewall. STUN does not travel through the HTTP or TLS proxy. There is no TURN fallback, so networks that block direct WebRTC connections cannot transfer files.
- The example Compose file persists the optional aggregate stats counter on the `p2ptransfer-data` named volume by setting `P2PTRANSFER_STATS_FILE=/var/lib/p2ptransfer/stats`. Set `P2PTRANSFER_STATS_FILE` to an empty value to disable statistics; with a bind mount, make the host directory writable by UID/GID `65532:65532`. The file contains one integer and no user or file information.
- Supply legal pages when required. Keep the container read-only, non-root and without Linux capabilities; do not log room URLs.

## Security and limitations

P2PTransfer is designed to keep the relay blind to file content, but it is not anonymity software.

- The relay can observe IP addresses, room identifiers, guest public keys, SDP/ICE signaling, timing and control-frame sizes. It does not receive file contents, names, manifests, hashes, private keys or verification codes.
- Direct WebRTC connections expose peer IP addresses to each other. Tor Browser cannot safely tunnel WebRTC UDP traffic.
- Encryption keys exist only in the browser tabs. Closing or reloading the host ends the session; clients cannot resume after the host room is gone.
- The server delivers the JavaScript that performs encryption. A compromised server, DNS or TLS path can serve modified code, and a compromised browser extension can read files directly.
- Traffic padding obscures exact payload sizes within its configured bounds, not the existence, timing or total volume of a transfer. Metadata stripping covers only supported formats and can remove embedded signatures.
- Large transfers depend on browser memory, storage quota and disk space. The protocol supports up to 32 files per manifest, 256 GiB per file and 512 GiB per manifest, but client resources may impose lower limits.
- The cryptography is not post-quantum. See [docs/threat-model.md](docs/threat-model.md) for the complete trust model and residual risks.

## Documentation

- [Protocol specification](docs/protocol.md): cryptographic handshake, frame formats, manifests, resume behavior, relay messages and limits.
- [Threat model](docs/threat-model.md): trust boundaries, mitigations, non-goals and residual risks.
- [Metadata stripping](docs/metadata-stripping.md): supported formats, retained fields and failure behavior.
- [Releases and container images](docs/releasing.md): versioning, image publication, retention and deployment.
- [Security policy](SECURITY.md): non-negotiable controls, reporting and required checks.
- [Development guide](AGENTS.md): repository layout, direct build commands, tests and contribution rules.

P2PTransfer is licensed under the GNU General Public License v3.0. See [LICENSE](LICENSE).
