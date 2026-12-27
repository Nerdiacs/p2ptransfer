import { initI18n, onLocaleChange, t, getLocale } from './i18n/index.js';
import { loadConfig, loadStats } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { formatCount } from './app/format.js';
import { FieldBackground } from './bg/field.js';
import { initInstallHint } from './pwa/install.js';

async function boot() {
  initI18n();
  const installHint = initInstallHint();
  const statsNode = document.querySelector('[data-stats]');
  let stats = null;
  const renderStats = () => {
    if (!statsNode) return;
    if (!stats) {
      statsNode.hidden = true;
      return;
    }
    statsNode.textContent = t('landing.stats', {
      completed: formatCount(stats.completedTransfers, getLocale()),
      active: formatCount(stats.activeSessions, getLocale()),
    });
    statsNode.hidden = false;
  };
  const stopStatsLocale = onLocaleChange(renderStats);

  let bg = null;
  let disposed = false;
  window.addEventListener('pagehide', () => {
    disposed = true;
    stopStatsLocale();
    installHint.dispose();
    bg?.dispose();
  }, { once: true });

  const [configResult, statsResult] = await Promise.allSettled([loadConfig(), loadStats()]);
  if (disposed) return;
  let config = { legal: { privacy: false, imprint: false } };
  if (configResult.status === 'fulfilled') config = configResult.value;
  stats = statsResult.status === 'fulfilled' ? statsResult.value : null;
  renderStats();
  bg = new FieldBackground(document.getElementById('bg'));
  // Static idle composition: no animation timer runs on the landing page.
  bg.set({ mode: 'idle', files: 0, clients: 0, progress: 0, speed: 0 });
  initChrome(config);
}

boot();
