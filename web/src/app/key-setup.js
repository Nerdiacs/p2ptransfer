// Shared private-key setup progress and panel. The active step holds at least
// KEY_SETUP_MIN_MS and shows determinate percentage progress, then holds a
// KEY_SETUP_SUCCESS_MS green tick animation before the controller proceeds.
import { el } from './dom.js';
import { t } from '../i18n/index.js';

export const KEY_SETUP_MIN_MS = 2000;
export const KEY_SETUP_SUCCESS_MS = 3000;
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
    successMs = KEY_SETUP_SUCCESS_MS,
    tickMs = KEY_SETUP_TICK_MS,
    now = defaultNow,
    setIntervalFn = (fn, ms) => setInterval(fn, ms),
    clearIntervalFn = (handle) => clearInterval(handle),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (handle) => clearTimeout(handle),
    onTick = null,
  } = {}) {
    this.minMs = minMs;
    this.successMs = successMs;
    this.tickMs = tickMs;
    this.now = now;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.onTick = onTick;
    this.startedAt = null;
    this.phase = 'generating';
    this.taskDone = false;
    this.cancelled = false;
    this.interval = null;
    this.delayTimer = null;
    this.delayResolve = null;
  }

  get elapsedMs() {
    if (this.startedAt === null) return 0;
    const elapsed = this.now() - this.startedAt;
    return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
  }

  get state() {
    if (this.phase === 'success') return { phase: 'success', progress: 1 };
    if (this.startedAt === null) return { phase: this.phase, progress: 0 };
    const ratio = this.minMs > 0 ? this.elapsedMs / this.minMs : 1;
    const progress = this.taskDone ? Math.min(1, ratio) : Math.min(0.99, ratio);
    return { phase: 'generating', progress: clampProgress(progress) };
  }

  async run(task) {
    this._stopTimers();
    this.cancelled = false;
    this.taskDone = false;
    this.phase = 'generating';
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
    this.taskDone = true;
    const remaining = this.minMs - this.elapsedMs;
    if (remaining > 0) {
      await this._wait(remaining);
      if (this.cancelled) return null;
    }
    this._stopInterval();
    this.phase = 'success';
    this._notify();
    await this._wait(this.successMs);
    if (this.cancelled) return null;
    this._stopTimers();
    this._notify();
    return value;
  }

  cancel() {
    this.cancelled = true;
    const resolve = this.delayResolve;
    this.delayResolve = null;
    this._stopTimers();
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
    if (this.onTick && !this.cancelled) this.onTick(this.state);
  }

  _stopInterval() {
    if (this.interval !== null) {
      this.clearIntervalFn(this.interval);
      this.interval = null;
    }
  }

  _stopTimers() {
    this._stopInterval();
    if (this.delayTimer !== null) {
      this.clearTimeoutFn(this.delayTimer);
      this.delayTimer = null;
      this.delayResolve = null;
    }
  }
}

function setupState(state) {
  const phase = state?.phase === 'success' ? 'success' : 'generating';
  const progress = phase === 'success' ? 1 : clampProgress(state?.progress);
  return { phase, progress, titleKey: phase === 'success' ? 'app.setupSuccessTitle' : 'app.setupTitle' };
}

export function renderKeySetupPanel(state = {}) {
  const view = setupState(state);
  const success = view.phase === 'success';
  return el('div', {
    class: `xp-panel key-setup-panel${success ? ' is-success' : ''}`,
    'data-setup-phase': view.phase,
  },
    el('div', { class: `key-setup-animation${success ? ' is-success' : ''}`, 'aria-hidden': 'true' },
      el('span', { class: 'key-setup-ring' }),
      el('span', { class: 'key-setup-key' }),
      el('span', { class: 'key-setup-check' }),
    ),
    el('h2', { 'data-setup-title': '', text: t(view.titleKey) }),
    el('p', { class: 'muted', 'data-setup-body': '', text: t('app.setupBody') }),
    el('div', { class: 'key-setup-progress-row' },
      el('span', { class: 'key-setup-percent', 'aria-hidden': 'true', 'data-setup-percent': '', text: formatKeySetupPercent(view.progress) }),
      el('progress', {
        class: 'progress key-setup-progress',
        max: '1',
        value: String(view.progress),
        'data-setup-progress': '',
        'aria-label': t('app.setupProgressLabel'),
      }),
    ),
  );
}

export function syncKeySetupPanel(root, state) {
  if (!root?.querySelector) return;
  const view = setupState(state);
  const success = view.phase === 'success';
  const panel = root.querySelector('.key-setup-panel');
  if (!panel) return;
  panel.classList.toggle('is-success', success);
  panel.dataset.setupPhase = view.phase;
  const animation = panel.querySelector('.key-setup-animation');
  if (animation) animation.classList.toggle('is-success', success);
  const title = panel.querySelector('[data-setup-title]');
  if (title) title.textContent = t(view.titleKey);
  const percent = panel.querySelector('[data-setup-percent]');
  if (percent) percent.textContent = formatKeySetupPercent(view.progress);
  const progress = panel.querySelector('[data-setup-progress]');
  if (progress) progress.value = view.progress;
}
