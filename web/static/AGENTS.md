# web/static
Generated browser assets that need stable logical names before the build hashes them.
- `pwa/` contains the favicon, Apple touch icon, standard and maskable app icons derived by `tools/icons` from `assets/logo_fullsize.png`. Never hand-edit these files; run `make icons` and commit the refreshed outputs.
- `tools/minify` reads `pwa/*.png` and `pwa/*.ico`, content-hashes each into `/assets/<name>.<hash>.<ext>`, and injects those URLs into the webmanifest and HTML placeholders. Only `.png` and `.ico` belong here. Files are served immutable.
- The webmanifest template is `web/site.webmanifest`; it references these images with `{{ASSET:<logical-name>}}` tokens resolved by `tools/minify`. Keep this guide current if the folder layout or build contract changes.
