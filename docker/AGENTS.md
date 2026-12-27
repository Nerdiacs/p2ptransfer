# docker

Container build and deployment definitions. The build context is always the repository root, even when `-f docker/...` selects a Dockerfile.

- `Dockerfile`: packages `dist/release/p2ptransfer` built by `make release` into `scratch`. It intentionally contains no shell, package manager, libc, CA roots, timezone data or writable directory. It runs as numeric UID/GID `65532:65532`, exposes HTTP 8080 and STUN UDP 3478 and accepts OCI version, revision and source labels. Keep it single-platform and one binary layer.
- `Dockerfile.dockerignore`: production-only allowlist for the binary. `dev.Dockerfile.dockerignore` and `e2e.Dockerfile.dockerignore` are BuildKit Dockerfile-specific ignores; keep needed source paths unignored when changing them.
- `dev.Dockerfile`: Go supervisor image for `make run`; source is mounted read-only at runtime and only `dist/` is writable.
- `e2e.Dockerfile`: Playwright image copying the prebuilt release binary, `e2e/` and `web/`; test-only, never part of production.
- `smoke-test.sh`: starts an image by tag or digest with read-only root, no capabilities, no stats file and no writable mounts, polls `/healthz`, prints logs on failure and always removes the container. Used for candidate and published images in CI.
- `compose.yaml`: pull-only example for `ghcr.io/nerdiacs/p2ptransfer:latest`, read-only root, no capabilities, no-new-privileges, numeric image user and a tiny `/tmp` tmpfs for optional aggregate stats. HTTP binds loopback for a local TLS proxy; STUN remains UDP. Replace the owner in forks and prefer a version tag or digest in production.
- `nginx.example.conf`: anonymous host nginx TLS template. Replace the example hostname and certificate paths; preserve HTTP-to-HTTPS redirect, TLS 1.2+, WebSocket upgrade headers, 120-second proxy timeout above the 25-second application ping, HSTS because TLS terminates here, and overwriting `X-Forwarded-For` with `$remote_addr` because the application trusts the first address. Do not add bot or error-page includes that are not shipped with nginx or dependencies on another project's paths.
- The version is not duplicated here. `VERSION` plus Makefile build arguments supply binary, image tag and OCI labels; the release workflow also supplies the commit SHA and repository URL.
- `scratch` compatibility is a security and size constraint. Do not add certificates, shells or debug tools unless the application gains a proven runtime requirement; update `docs/releasing.md`, README and the workflow smoke check with any image behavior change.
