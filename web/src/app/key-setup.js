// Shared private-key generation progress. This visual is non-blocking and is
// cancelled by the controllers as soon as key generation is ready; it never
// adds an artificial delay before networking starts.
import { el } from './dom.js';
import { t } from '../i18n/index.js';

export const KEY_SETUP_MIN_MS = 2000;
const KEY_SETUP_TICK_MS = 100;

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function clampProgress(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

export function formatKeySetupPercent(progress) {
  return `${Math.round(clampProgress(progress) * 100)}%`;
}

export class KeySetupRun {
  constructor({
    minMs = KEY_SETUP_MIN_MS,
    tickMs = KEY_SETUP_TICK_MS,
    now = defaultNow,
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (handle) => clearInterval(handle),
    onTick = null,
  } = {}) {
    this.minMs = minMs;
    this.tickMs = tickMs;
    this.now = now;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.onTick = onTick;
    this.startedAt = null;
    this.cancelled = false;
    this.interval = null;
  }

  get state() {
    if (this.startedAt === null) return { progress: 0 };
    const ratio = this.minMs > 0 ? this.now() - this.startedAt : this.minMs;
    return { progress: clampProgress(Math.min(0.99, Math.max(0, ratio / this.minMs))) };
  }

  async run(task) {
    this._stopInterval();
    this.cancelled = false;
    this.startedAt = this.now();
    this._notify();
    this.interval = this.setIntervalFn(() => this._notify(), this.tickMs);
    try {
      const value = await task();
      return this.cancelled ? null : value;
    } finally {
      this._stopInterval();
    }
  }

  cancel() {
    this.cancelled = true;
    this._stopInterval();
  }

  _notify() {
    if (this.onTick && !this.cancelled) this.onTick(this.state);
  }

  _stopInterval() {
    if (this.interval !== null) {
      this.clearIntervalFn(this.interval);
      this.interval = null;
    }
  }
}

export function renderKeySetupPanel(state = {}) {
  const progress = clampProgress(state?.progress);
  return el('div', { class: 'xp-panel key-setup-panel' },
    el('div', { class: 'key-setup-animation', 'aria-hidden': 'true' },
      el('span', { class: 'key-setup-ring' }),
      el('span', { class: 'key-setup-key' }),
    ),
    el('h2', { 'data-setup-title': '', text: t('app.setupTitle') }),
    el('p', { class: 'muted', text: t('app.setupBody') }),
    el('div', { class: 'key-setup-progress-row' },
      el('span', { class: 'key-setup-percent', 'aria-hidden': 'true', 'data-setup-percent': '', text: formatKeySetupPercent(progress) }),
      el('progress', {
        class: 'progress key-setup-progress',
        max: '1',
        value: String(progress),
        'data-setup-progress': '',
        'aria-label': t('app.setupProgressLabel'),
      }),
    ),
  );
}

export function syncKeySetupPanel(root, state) {
  if (!root?.querySelector) return;
  const progress = clampProgress(state?.progress);
  const percent = root.querySelector('[data-setup-percent]');
  if (percent) percent.textContent = formatKeySetupPercent(progress);
  const bar = root.querySelector('[data-setup-progress]');
  if (bar) bar.value = progress;
}
