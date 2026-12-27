# web/static

Generated browser assets that need stable logical names before the build hashes them.

- `pwa/` contains favicon, Apple touch icon, standard and maskable app icons derived by `tools/icons` from `assets/logo_fullsize.png`. Never hand-edit; run `make icons` and commit refreshed outputs.
- `tools/minify` reads `pwa/*.png` and `pwa/*.ico`, content-hashes each into `/assets/<name>.<hash>.<ext>`, and injects URLs into the webmanifest and HTML placeholders. Only `.png`/`.ico` belong here; files are served immutable.
- The webmanifest template is `web/site.webmanifest`; it references these images with `{{ASSET:<logical-name>}}` resolved by `tools/minify`. Keep this guide current if layout/build contract changes.
