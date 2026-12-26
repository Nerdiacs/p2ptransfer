import { initI18n, applyStatic, onLocaleChange, t } from './i18n/index.js';
import { loadConfig } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { HostController } from './app/host.js';
import { GuestController } from './app/guest.js';
import { LatticeBackground } from './bg/lattice.js';
import { el, clear } from './app/dom.js';

async function boot() {
  initI18n();
  applyStatic(document);
  const root = document.getElementById('app-root');
  const bg = new LatticeBackground(document.getElementById('bg'));
  let config;
  try {
    config = await loadConfig();
  } catch {
    clear(root);
    root.append(el('section', { class: 'glass stage' }, el('h1', { text: t('app.fatalTitle') }), el('p', { class: 'muted', text: t('app.error.config') })));
    return;
  }
  initChrome(config, bg);
  let controller;
  try {
    if (location.pathname === '/send') controller = new HostController(root, config, bg);
    else controller = new GuestController(root, config, bg);
  } catch {
    clear(root);
    root.append(el('section', { class: 'glass stage' }, el('h1', { text: t('app.fatalTitle') }), el('p', { class: 'muted', text: t('app.error.analysis_failed') })));
    return;
  }
  onLocaleChange(() => { controller.onLocaleChange(); });
  window.addEventListener('pagehide', () => controller.dispose(), { once: true });
}

void boot();
