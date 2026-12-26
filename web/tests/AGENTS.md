# web/tests
Node built-in test runner suites + fixtures + deterministic protocol vectors.
- `core.test.mjs`: strict base64url, ECDH/SAS/auth token agreement, SAS mapping/emoji set, frame size/tamper/wrong key/wrong epoch, max chunk, Merkle streaming vs one-shot, padding counts/PadPool, filename sanitizer, manifest rejection, ProtocolError.
- `vectors.test.mjs`: re-derives the fixed vector file with Web Crypto and checks transcript/SAS/auth/control+data frame hashes. `generate-vectors.mjs`: ONLY generator for `vectors/protocol-vectors.json` (fixed P-256 private keys are test-only). Go `internal/protocoltest` independently verifies the same file with stdlib; regenerate only with intentional spec/version changes.
- `strip.test.mjs`: EXIF little/big-endian keep/partial/full, malformed fail-closed; JPEG metadata + scan preservation; PNG CRC/text/eXIf/fail-closed; WebP VP8X/EXIF/XMP; detection/extension mismatch. Uses independent builders in `fixtures.mjs` (cat handles nested arrays/typed arrays). `fixtures.mjs` must stay test-only, never imported by app code.
- `i18n.test.mjs`: locale detection/fallback, en/de key + placeholder parity, missing-key behavior.
- `pwa.test.mjs`: install-hint platform/in-app/standalone detection plus a tiny fake-DOM controller check for iOS manual steps, Android `beforeinstallprompt` upgrade, one-click prompt use and hiding.
- `ui.test.mjs`: coarse file-kind classifier, aggregate file summary, rolling speed meter, and background scene clamping/bounds/driver response. No DOM or network; add pure-helper tests here.
- Run: `cd web && node --test tests/*.test.mjs` (Node 26, uses global WebCrypto/Blob). Add fixtures/tests for every parser/protocol change; never make tests depend on wall-clock or network. Update this guide when adding/removing suites.
