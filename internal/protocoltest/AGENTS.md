# internal/protocoltest
Independent cross-language verification of browser protocol vectors using only Go stdlib.
- `vectors_test.go` reads `../../web/tests/vectors/protocol-vectors.json`, re-derives transcript hash, ECDH, HKDF keys, SAS, HMAC auth tokens, and rebuilds/seals/opens control and data frames byte-exactly (fixed zero padding). It intentionally duplicates the spec rather than importing app code. The single independent test opts into `t.Parallel()`.
- Vectors are generated only by `cd web && node tests/generate-vectors.mjs`; JS test `web/tests/vectors.test.mjs` checks the same file. Regenerate on intentional protocol changes after bumping version/docs; never hand-edit vector fields.
- If this test fails, do not “fix” Go to match a bug blindly: confirm the spec change in `docs/protocol.md`, update JS, vectors, and Go together.
