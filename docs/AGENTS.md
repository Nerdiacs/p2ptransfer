# docs
Normative documentation; code and docs must change together.
- `protocol.md`: link/crypto transcript/HKDF labels/SAS/auth/frame layouts/control schemas/file streaming/padding/resume/relay WS/tickets/limits. Update for any wire, state, key-label, bound or message change; regenerate vectors and bump version for incompatible changes.
- `threat-model.md`: assets, trust boundaries, threats T1–T9 with mitigations, residual/non-goals (code publisher caveat, IP/Tor, traffic analysis, no PQ, reload loss, browser memory, unsupported formats, denial of service).
- `metadata-stripping.md`: policies, categories, mixed-container drop rule, per-format behavior, failure table, report/notes, out-of-scope formats and limits. Must stay exact with `web/src/strip/*` and worker gating.
- `AGENTS.md` in each feature folder is the AI-maintained map (purpose/files/invariants/tests/update rule); update it on every change to that folder. `make check-docs` checks existence for tracked folders.
- Do not add marketing claims that contradict threat-model residuals. Keep README/config table synchronized with actual env vars.
