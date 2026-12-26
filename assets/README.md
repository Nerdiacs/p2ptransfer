# Brand artwork

`logo_fullsize.png` is the source for the favicon, app icons, iOS home-screen icon and maskable Android icons.

Replace it with a square PNG that has transparency around the artwork, then regenerate the derived assets:

```sh
make icons
```

Without Docker, run:

```sh
cd tools/icons
go run . -src ../../assets/logo_fullsize.png -out ../../web/static/pwa
```

The generator crops the transparent margin automatically, so consistent spacing is added for each target size. Standard, Apple and favicon outputs keep transparency; only the maskable Android variants are filled full-bleed with the dark page background, as required for adaptive icons. Do not edit files under `web/static/pwa/` by hand. After regenerating, rebuild the frontend assets with `make assets` or your normal build command.
