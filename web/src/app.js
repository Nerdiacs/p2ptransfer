import { initI18n, onLocaleChange, t } from './i18n/index.js';
import { loadConfig } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { HostController } from './app/host.js';
import { GuestController } from './app/guest.js';
import { FieldBackground } from './bg/field.js';
import { el, clear } from './app/dom.js';
import { openLeaveDialog } from './app/modal.js';

async function boot() {
  initI18n();
  const root = document.getElementById('app-root');
  const bg = new FieldBackground(document.getElementById('bg'));
  bg.set({ mode: 'idle' });
  let config;
  try {
    config = await loadConfig();
  } catch {
    clear(root);
    root.append(el('div', { class: 'xp-panel state-card' }, el('h1', { text: t('app.fatalTitle') }), el('p', { class: 'muted', text: t('app.error.config') })));
    return;
  }
  initChrome(config);
  let controller;
  try {
    if (location.pathname === '/send') controller = new HostController(root, config, bg);
    else controller = new GuestController(root, config, bg);
  } catch {
    clear(root);
    root.append(el('div', { class: 'xp-panel state-card' }, el('h1', { text: t('app.fatalTitle') }), el('p', { class: 'muted', text: t('app.error.analysis_failed') })));
    return;
  }
  onLocaleChange(() => { controller.onLocaleChange(); });

  let allowExit = false;
  const leave = () => {
    allowExit = true;
    window.location.assign('/');
  };
  const interceptLeave = (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    ev.preventDefault();
    if (controller.shouldConfirmLeave?.() === false) {
      leave();
      return;
    }
    openLeaveDialog({ onConfirm: leave });
  };
  for (const node of document.querySelectorAll('.titlebar-close, .xp-titlebar .brand')) {
    node.addEventListener('click', interceptLeave);
  }
  const guardUnload = (ev) => {
    if (allowExit || !controller.shouldGuardExit?.()) return;
    ev.preventDefault();
    ev.returnValue = '';
  };
  window.addEventListener('beforeunload', guardUnload);
  window.addEventListener('pagehide', () => {
    controller.dispose();
    bg.dispose();
  }, { once: true });
}

void boot();
