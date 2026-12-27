// Shared private-key setup timing and panel. The visible key step always runs
// for at least KEY_SETUP_MIN_MS; slower runs show real elapsed time and an
// indeterminate progress bar instead of fabricating a percentage.
import { el } from './dom.js';
import { getLocale, t } from '../i18n/index.js';

export const KEY_SETUP_MIN_MS = 2000;
const KEY_SETUP_TICK_MS = 100;
const NUMBER_FORMATS = {
  en: new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  de: new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
};

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function elapsedValue(elapsedMs) {
  return Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
}

export function formatKeySetupElapsed(elapsedMs, lang = 'en') {
  const seconds = elapsedValue(elapsedMs) / 1000;
  return `${NUMBER_FORMATS[lang === 'de' ? 'de' : 'en'].format(seconds)} s`;
}

export function keySetupLongRunning(elapsedMs) {
  return Number.isFinite(elapsedMs) && elapsedMs > KEY_SETUP_MIN_MS;
}

export class KeySetupRun {
  constructor({
    minMs = KEY_SETUP_MIN_MS,
    tickMs = KEY_SETUP_TICK_MS,
    now = defaultNow,
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (handle) => clearInterval(handle),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (handle) => clearTimeout(handle),
    onTick = null,
  } = {}) {
    this.minMs = minMs;
    this.tickMs = tickMs;
    this.now = now;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.onTick = onTick;
    this.startedAt = null;
    this.cancelled = false;
    this.interval = null;
    this.delayTimer = null;
    this.delayResolve = null;
  }

  get elapsedMs() {
    if (this.startedAt === null) return 0;
    return elapsedValue(this.now() - this.startedAt);
  }

  async run(task) {
    this._stopTimers();
    this.cancelled = false;
    this.startedAt = this.now();
    this._notify();
    this.interval = this.setIntervalFn(() => this._notify(), this.tickMs);
    let value;
    try {
      value = await task();
    } catch (err) {
      this._stopTimers();
      throw err;
    }
    if (this.cancelled) return null;
    const remaining = this.minMs - this.elapsedMs;
    if (remaining > 0) {
      await this._wait(remaining);
      if (this.cancelled) return null;
    }
    this._stopTimers();
    this._notify();
    return value;
  }

  cancel() {
    this.cancelled = true;
    this._stopTimers();
    const resolve = this.delayResolve;
    this.delayResolve = null;
    if (resolve) resolve();
  }

  _wait(ms) {
    return new Promise((resolve) => {
      this.delayResolve = resolve;
      this.delayTimer = this.setTimeoutFn(() => {
        this.delayTimer = null;
        this.delayResolve = null;
        resolve();
      }, ms);
    });
  }

  _notify() {
    if (this.onTick && !this.cancelled) this.onTick(this.elapsedMs);
  }

  _stopTimers() {
    if (this.interval !== null) {
      this.clearIntervalFn(this.interval);
      this.interval = null;
    }
    if (this.delayTimer !== null) {
      this.clearTimeoutFn(this.delayTimer);
      this.delayTimer = null;
    }
  }
}

function keySetupProgress() {
  return el('progress', {
    class: 'progress key-setup-progress',
    max: '1',
    'data-setup-progress': '',
    'aria-label': t('app.setupProgressLabel'),
  });
}

export function renderKeySetupPanel(elapsedMs = 0) {
  const elapsed = elapsedValue(elapsedMs);
  return el('div', { class: 'xp-panel key-setup-panel' },
    el('div', { class: 'key-setup-animation', 'aria-hidden': 'true' },
      el('span', { class: 'key-setup-ring' }),
      el('span', { class: 'key-setup-key' }),
    ),
    el('h2', { text: t('app.setupTitle') }),
    el('p', { class: 'muted', text: t('app.setupBody') }),
    el('div', { class: 'key-setup-timing' },
      el('span', {
        class: 'key-setup-elapsed', role: 'timer', 'data-setup-elapsed': '',
        text: formatKeySetupElapsed(elapsed, getLocale()),
      }),
    ),
    keySetupLongRunning(elapsed)
      ? keySetupProgress()
      : el('div', { class: 'key-setup-track', 'data-setup-track': '', 'aria-hidden': 'true' },
        el('span', { class: 'key-setup-fill' }),
      ),
  );
}

export function syncKeySetupTimer(root, elapsedMs) {
  if (!root?.querySelector) return;
  const elapsed = elapsedValue(elapsedMs);
  const elapsedNode = root.querySelector('[data-setup-elapsed]');
  if (elapsedNode) elapsedNode.textContent = formatKeySetupElapsed(elapsed, getLocale());
  if (!keySetupLongRunning(elapsed)) return;
  const track = root.querySelector('[data-setup-track]');
  if (track) track.replaceWith(keySetupProgress());
}
