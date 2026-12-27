# .github

- `workflows/release.yml`: the only release worker. `push` on `main` changing `VERSION` starts it, and manual `workflow_dispatch` can resume or retry the checked-out commit. Manual dispatch still passes through the version gate; it cannot bypass ordering, release immutability or cleanup rules. No pull-request or arbitrary-push release path.
- Keep `permissions: {}` at workflow level and grant only `contents: write` plus `packages: write` in the release job. Authentication is the repository `GITHUB_TOKEN` (`GH_TOKEN`); never add PATs, Docker Hub credentials or long-lived registry secrets.
- Checkout has `persist-credentials: false`. The token is scoped only to the gate, draft, login, publish and prune steps; tests and image builds must not inherit it. Pin third-party actions by full commit SHA and do not add a Docker publishing action when the Docker CLI plus `tools/release` cover the operation.
- Ordering is deliberate: gate, candidate build and health check, draft release, immutable image push and label/digest verification, release publication with digest, `latest`, prune, logout. Do not move image publication ahead of the verified build or prune ahead of publication.
- Tests run manually before bumping `VERSION`; the workflow intentionally does not run `make test`, `make check` or E2E to conserve GitHub Actions minutes. Do not reintroduce test suites into the release job.
- Step conditions and outputs are written by `tools/release gate`. Keep shell interpolation limited to validated version/image/digest values or gate booleans; do not interpolate release notes or API text into shell commands.
- The job is serialized by a repository-wide concurrency group without cancelling the running release. A pending older run may be replaced by a newer queued version; that is intentional.
- Update `docs/releasing.md` and `docker/AGENTS.md` with any sequence, permission or credential change. Run the release helper tests and validate workflow YAML before merging.
