# tools/icons

Build-only Go module with no external dependencies. Derives web icons from `assets/logo_fullsize.png`.

- Command: `go run . -src ../../assets/logo_fullsize.png -out ../../web/static/pwa` (`-src`/`-out` required). `make icons` wraps it in the build container.
- `icons.go`: decodes PNG, finds the alpha bounding box at threshold 8, crops without resampling the source, centers without stretching. Resizing uses a normalized area filter when shrinking and linear interpolation when growing in premultiplied alpha. Outputs preserve source alpha plus transparent spacing, except maskable icons, which fill the square with `#080c14` (page background).
- Outputs/fills: `icon-192.png`/`icon-512.png` (82%, transparent, manifest `any`), `icon-maskable-192.png`/`icon-maskable-512.png` (56%, opaque, fits 80% maskable safe circle), `apple-touch-icon.png` (180 px, 80%, transparent), `favicon.ico` (16/32/48 px PNG frames, 88%, transparent). Never bake rounded corners into icons; launchers apply masks.
- Outputs are checked-in build inputs consumed by `tools/minify`; re-run after replacing the logo and keep generator/derived files in sync. Never add runtime deps; image processing stays in this separate module.
- Tests are `t.Parallel()`-safe and cover alpha cropping, premultiplied edge resampling, every output size/background and ICO frame parsing. Update this guide and tests when names/sizes/fills change.
