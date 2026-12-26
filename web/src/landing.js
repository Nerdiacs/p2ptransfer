import { initI18n, applyStatic, getLocale, onLocaleChange } from './i18n/index.js';
import { loadConfig } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { LatticeBackground } from './bg/lattice.js';

async function boot() {
  initI18n();
  applyStatic(document);
  let config = { legal: { privacy: false, imprint: false } };
  try { config = await loadConfig(); } catch { /* landing still works; legal links stay hidden */ }
  const bg = new LatticeBackground(document.getElementById('bg'));
  bg.set({ mode: 'idle', progress: 0, peers: 0 });
  initChrome(config, bg);

  // Decorative memory-card cells; purely presentational and state-free.
  const cells = document.getElementById('memory-cells');
  if (cells) {
    const pattern = [0, 1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 0, 1];
    pattern.forEach((on, i) => {
      const cell = document.createElement('span');
      cell.className = 'memory-cell' + (on ? (i % 5 === 0 ? ' is-warm' : ' is-lit') : '');
      cells.append(cell);
    });
  }

  onLocaleChange(() => {
    applyStatic(document);
    bg.set({ mode: 'idle' });
    void getLocale();
  });
}

boot();
