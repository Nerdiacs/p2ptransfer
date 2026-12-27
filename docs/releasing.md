# Releases and container images

`VERSION` is the single source for the application release version. Use a stable semantic version such as `1.4.0`; the file contains only the version and an optional final newline. Tags use `v1.4.0`, image tags use `1.4.0`, and both derive from the same value.

## Releasing

1. Change `VERSION` to a version strictly newer than the newest published release.
2. Merge the change into `main`.

A push to `main` that changes `VERSION` starts `.github/workflows/release.yml`. Other pushes do not run the release path. The workflow can also be started manually with `workflow_dispatch` to retry or resume the current commit. Manual runs still pass through the same version gate and cannot republish a completed version or bypass ordering. The workflow is serialized per repository, so overlapping version changes cannot publish or prune against each other. If several changes queue before the workflow starts, the newest queued run supersedes older pending runs.

Run the full local test suite before bumping `VERSION`. The release workflow intentionally does not run unit, integration or browser tests, which keeps GitHub Actions usage small.

The release path:

1. Validates the version and compares it with published GitHub Releases and GHCR package tags.
2. Builds the candidate image and checks that a read-only, capability-dropped container answers `/healthz`.
3. Creates a draft GitHub Release anchored to that commit.
4. Pushes the immutable image version, verifies its version and revision labels plus its digest, and checks the pushed image again.
5. Updates the draft with the image digest and publishes the stable GitHub Release.
6. Moves `latest` to the verified digest.
7. Verifies `latest`, then removes artifacts beyond the newest four released versions.

A failure before step 4 leaves no public release. A failure after a push leaves the draft hidden for a retry. The workflow never overwrites an existing version tag or moves `latest` backwards. Re-running it with the same commit resumes an incomplete version while that version is still the newest; a retry for an older version stops rather than changing the current release line.

## Versions and tags

- Only stable `MAJOR.MINOR.PATCH` versions are accepted. Prereleases, build metadata, leading zeroes and versions older than a published release are rejected.
- A published version is immutable. An image version that already exists is pulled and checked against the tested commit instead of being rebuilt over.
- `latest` follows the newest published stable version. It is an alias, not an additional retained image.
- Releases do not attach binaries or image archives. The static container image is the distributable artifact; GitHub's automatic source archives remain available for each retained tag.

## Retention

The newest four released versions are kept as one set across GitHub Releases and GHCR. A version counts when this workflow has a managed release or image for it. The current release and `latest` are always protected. Cleanup runs only after publication and image verification succeed.

Deleting an old version removes its GitHub Release, source tag and container package version. Before deleting an image, cleanup checks every tag on it. An image with a manual, shared or unrecognized tag is not deleted, and cleanup stops with an error rather than removing someone else's tag. Releases and images without the workflow's managed-release marker are never modified. A cleanup failure does not roll back the successful release and can be retried.

GitHub may take time to reflect freed storage after package versions are deleted.

## Credentials and package visibility

The workflow uses the repository-scoped `GITHUB_TOKEN` for GitHub Releases, tags, GHCR pushes and package deletion. It declares only `contents: write` and `packages: write`; no personal access token or repository secret is required. Credentials are sent to Docker through stdin and removed when the job ends.

The image is published as `ghcr.io/<owner>/<repository>:<version>` and `:latest`, with lowercase names. The OCI source label links the package to the repository. A newly created GHCR package may start private even when the repository is public. Set its visibility in the package settings if anonymous `docker pull` is intended; the workflow does not change visibility automatically.

Package deletion requires the token to retain package administration through that repository link. The workflow stops with the API error if GitHub does not grant it, rather than falling back to a more powerful credential.

## Container image

The production image is built from `docker/Dockerfile` after `make release`. The binary is static, built with `CGO_ENABLED=0`, stripped of debug information and repository paths, and embeds the minified frontend. The final `scratch` stage contains the binary and a `/var/lib/p2ptransfer` mount-point directory owned by UID/GID `65532:65532`, and runs as that user.

There is no shell, package manager, libc, CA bundle, timezone database or writable temp directory. The server does not call outbound HTTPS; operator-supplied TLS files are read from mounted paths. The example `docker/compose.yaml` runs with a read-only root filesystem and mounts the `p2ptransfer-data` named volume at `/var/lib/p2ptransfer` for the optional aggregate stats counter, persisting it across container recreation. Docker initializes a fresh volume with the directory ownership from the image; a bind-mounted replacement must be writable by UID/GID `65532:65532`. Images target `linux/amd64`.

The example uses `ghcr.io/nerdiacs/p2ptransfer:latest`. Replace the owner for forks and prefer an immutable version tag or digest in production. Upgrading a deployment means changing that tag or digest and recreating the container; session state is in memory and is not migrated.

## Local checks

Testing is a local prerequisite, not part of the release workflow. `make check` covers docs validation, unit suites and browser E2E. `make test` runs the release helper's version, state-machine and GitHub API tests alongside the other unit suites. The helper lives in `tools/release` and uses only the Go standard library. Its tests cover version parsing, stale and duplicate versions, resumable drafts, digest mismatches, paginated listing, retention of the newest four versions, protection of `latest` and shared tags, and idempotent publication requests.
