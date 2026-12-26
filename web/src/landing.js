import { initI18n } from './i18n/index.js';
import { loadConfig } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { FieldBackground } from './bg/field.js';
import { initInstallHint } from './pwa/install.js';

async function boot() {
  initI18n();
  const installHint = initInstallHint();
  let bg = null;
  let disposed = false;
  window.addEventListener('pagehide', () => {
    disposed = true;
    installHint.dispose();
    bg?.dispose();
  }, { once: true });

  let config = { legal: { privacy: false, imprint: false } };
  try { config = await loadConfig(); } catch { /* landing still works; legal links stay hidden */ }
  if (disposed) return;
  bg = new FieldBackground(document.getElementById('bg'));
  // Static idle composition: no animation timer runs on the landing page.
  bg.set({ mode: 'idle', files: 0, clients: 0, progress: 0, speed: 0 });
  initChrome(config);
}

boot();
