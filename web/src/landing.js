import { initI18n, onLocaleChange, t, getLocale } from './i18n/index.js';
import { loadConfig, loadStats } from './app/config.js';
import { initChrome } from './app/chrome.js';
import { formatCount } from './app/format.js';
import { FieldBackground } from './bg/field.js';
import { initInstallHint } from './pwa/install.js';

const STATS_REFRESH_MS = 20000;

async function boot() {
  initI18n();
  const installHint = initInstallHint();
  const statsPanel = document.querySelector('[data-stats-panel]');
  const completedNode = document.querySelector('[data-stat-completed]');
  const activeNode = document.querySelector('[data-stat-active]');
  const liveCell = document.querySelector('[data-live-cell]');
  const liveHelpNode = document.querySelector('[data-stat-live-help]');
  let stats = null;
  let statsTimer = null;
  let statsLoading = false;
  let disposed = false;

  const setStatValue = (node, text) => {
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-long', text.length > 11);
  };

  const stopStatsTimer = () => {
    if (statsTimer !== null) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
  };

  const renderStats = () => {
    if (!statsPanel) return;
    if (!stats) {
      statsPanel.hidden = true;
      return;
    }
    const completed = formatCount(stats.completedTransfers, getLocale());
    const active = formatCount(stats.activeSessions, getLocale());
    const activeZero = stats.activeSessions === 0n;
    setStatValue(completedNode, completed);
    setStatValue(activeNode, active);
    liveCell?.classList.toggle('is-zero', activeZero);
    if (liveHelpNode) liveHelpNode.textContent = t(activeZero ? 'landing.liveZero' : 'landing.liveHelp');
    statsPanel.hidden = false;
  };

  const refreshStats = async () => {
    if (statsLoading || disposed) return;
    statsLoading = true;
    try {
      const next = await loadStats();
      if (disposed) return;
      stats = next;
      renderStats();
      if (!stats) stopStatsTimer();
    } catch {
      if (disposed) return;
      stats = null;
      renderStats();
      stopStatsTimer();
    } finally {
      statsLoading = false;
    }
  };

  const startStatsTimer = () => {
    stopStatsTimer();
    if (disposed || !stats || document.hidden) return;
    statsTimer = setInterval(() => { void refreshStats(); }, STATS_REFRESH_MS);
  };

  const onVisibility = () => {
    if (document.hidden) {
      stopStatsTimer();
      return;
    }
    if (!stats) return;
    void refreshStats().then(startStatsTimer);
  };
  document.addEventListener('visibilitychange', onVisibility);

  const stopStatsLocale = onLocaleChange(renderStats);

  let bg = null;
  window.addEventListener('pagehide', () => {
    disposed = true;
    stopStatsLocale();
    stopStatsTimer();
    document.removeEventListener('visibilitychange', onVisibility);
    installHint.dispose();
    bg?.dispose();
  }, { once: true });

  const [configResult] = await Promise.allSettled([loadConfig(), refreshStats()]);
  if (disposed) return;
  let config = { legal: { privacy: false, imprint: false } };
  if (configResult.status === 'fulfilled') config = configResult.value;
  renderStats();
  startStatsTimer();
  bg = new FieldBackground(document.getElementById('bg'));
  // Static idle composition: no animation timer runs on the landing page.
  bg.set({ mode: 'idle', files: 0, clients: 0, progress: 0, speed: 0 });
  initChrome(config);
}

boot();
