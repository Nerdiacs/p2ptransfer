# web/src/pwa

Landing-page install hint only. PWA manifest/icon links are static HTML in both pages; this module never adds the hint to `/send` or transfer routes and registers no service worker.

- Detection is presentational: Android shows manual browser-menu guidance until `beforeinstallprompt` arrives, then offers the native one-click prompt. iOS shows manual Share > Add to Home Screen steps (no triggering API). In-app browsers/desktop are excluded; standalone/installed hides the hint.
- `initInstallHint()` binds `#install-hint`, defers `beforeinstallprompt`, calls `prompt()` only from button click and hides the card for the current page view after install/dismissal. Dismissal not persisted; only language uses localStorage.
- All text comes from `install.*` i18n keys; body rerenders on locale changes with plain DOM text (no HTML injection). `landing.js` owns the instance and disposes on `pagehide`.
- PWA metadata lives in `web/index.html`, `web/app.html`, `web/site.webmanifest` (icon URL placeholders resolved at build time). CSP allows only same-origin manifests (`manifest-src 'self'`). Update tests and this guide when detection, prompting or markup changes.
