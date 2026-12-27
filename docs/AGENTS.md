# docs

Normative documentation; code and docs must change together. `copy-style.md` is the shared writing/typography rulebook for AI and humans: always ASCII hyphen-minus `-`, never em/en dashes; short honest UI copy; product name P2PTransfer.

- `protocol.md`: normative protocol v5 (per-client crypto v2, transport greeting v3, relay message/topology v3, session control v4): roles/link, crypto transcript/HKDF labels/SAS/auth, frame layouts, control-message schemas, manifests/updates/consent/streaming/Merkle/pause-resume, relay WebSocket messages/rooms/slots/tickets/complete stats/lifecycle/rate limits, limits and versioning. Update on any wire, state, key-label, bound or message change; regenerate vectors and bump version for incompatible changes.
- `threat-model.md`: assets, trust boundaries, code-publisher caveat, threats T1-T11 with concise mitigations, non-goals/residual risks (IP/Tor, traffic analysis, no post-quantum, reload loss, storage/memory, metadata coverage, denial of service, aggregate counters, STUN). Keep aligned with `SECURITY.md` and `protocol.md`.
- `metadata-stripping.md`: boolean per-file/global policy, locked acceptance, categories/report, allowlist rebuild and display-data retention, per-format behavior, failure table and limits. Must stay exact with `web/src/strip/*` and worker gating.
- `copy-style.md`: hyphen-minus rule, honest copy and product naming for UI strings, docs, tests, comments and commits.
- `releasing.md`: `VERSION` contract, test/draft/image/publish/prune order, immutable tags, four-version retention, token permissions, GHCR visibility and scratch image constraints. Keep synchronized with `.github/workflows/release.yml`, `tools/release`, `docker/` and `VERSION`; document recovery behavior when changing the workflow.
- Each feature folder's `AGENTS.md` is the concise AI-maintained map (purpose, files, invariants, tests/update rule); update it on every change to that folder. `make check-docs` checks existence for tracked folders.
- Do not add marketing claims contradicting threat-model residuals. Keep the README configuration table synchronized with actual env vars in `internal/config`.
