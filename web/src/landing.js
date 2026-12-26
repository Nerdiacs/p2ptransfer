import { initI18n } from './i18n/index.js';
import { loadConfig } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { FieldBackground } from './bg/field.js';

async function boot() {
  initI18n();
  let config = { legal: { privacy: false, imprint: false } };
  try { config = await loadConfig(); } catch { /* landing still works; legal links stay hidden */ }
  const bg = new FieldBackground(document.getElementById('bg'));
  // Static idle composition: no animation timer runs on the landing page.
  bg.set({ mode: 'idle', files: 0, clients: 0, progress: 0, speed: 0 });
  initChrome(config);
  window.addEventListener('pagehide', () => bg.dispose(), { once: true });
}

boot();
