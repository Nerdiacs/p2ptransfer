# assets
Brand artwork source, not runtime output.
- `logo_fullsize.png` is the only hand-edited image. It is the P2PTransfer mark on a transparent background with empty margin around the artwork. Replace it with new artwork, then run `make icons` (or `cd tools/icons && go run . -src ../../assets/logo_fullsize.png -out ../../web/static/pwa`).
- Do not hand-edit derived icons in `web/static/pwa/`. The generator crops to the alpha bounding box, resizes with premultiplied-alpha area filtering, and preserves transparency except on full-bleed maskable Android icons.
- Keep this guide and `README.md` current when the source or workflow changes. Rebuild both web variants after regenerating assets.
