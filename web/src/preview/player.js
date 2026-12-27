// Parent-owned XP-style media player. The file itself is decoded only in the
// sandboxed /preview runner; this module owns all visible chrome and input.
import { el } from '../app/dom.js';
import { brandLogo } from '../app/brand.js';
import { t } from '../i18n/index.js';
import { buildPreviewItems, previewNeighbor } from './catalog.js';
import {
  FRAME_URL, FRAME_INIT, FRAME_LOAD, FRAME_PLAY, FRAME_PAUSE, FRAME_SEEK, FRAME_EVENT,
  EVENT_LOADED, EVENT_META, EVENT_STATE, EVENT_SPECTRUM, EVENT_ERROR,
} from './protocol.js';
import { SPECTRUM_BANDS, normalizeSpectrumLevels, smoothSpectrumLevels } from './spectrum.js';

const LOAD_TIMEOUT_MS = 30000;
const SEEK_STEPS = 1000;

let motionQuery = null;

function reducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  if (!motionQuery) motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  return motionQuery.matches;
}

function formatClock(value) {
  if (!Number.isFinite(value) || value < 0) return '--:--';
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export class PreviewPlayer {
  constructor() {
    this.isOpen = false;
    this.overlay = null;
    this.player = null;
    this.frame = null;
    this.port = null;
    this.frameReady = false;
    this.stage = null;
    this.message = null;
    this.title = null;
    this.position = null;
    this.prevBtn = null;
    this.playBtn = null;
    this.nextBtn = null;
    this.closeBtn = null;
    this.seek = null;
    this.timeCurrent = null;
    this.timeDuration = null;
    this.timeline = null;
    this.items = [];
    this.current = null;
    this.currentBlob = null;
    this.status = 'loading';
    this.playing = false;
    this.wantPlaying = false;
    this.pendingAutoplay = false;
    this.duration = 0;
    this.currentTime = 0;
    this.seekable = false;
    this.loadId = 0;
    this.loadTimer = 0;
    this.scrubbing = false;
    this.scrubTime = 0;
    this.opener = null;
    this.restoreFocus = null;
    this.bars = [];
    this.spectrumLevels = new Array(SPECTRUM_BANDS).fill(0);
    this.spectrumTargets = new Array(SPECTRUM_BANDS).fill(0);
    this.spectrumFrame = 0;
    this.spectrumAt = 0;
    this.onKeydown = (ev) => this._handleKeydown(ev);
  }

  open(items, fileId, opts = {}) {
    const list = buildPreviewItems(items);
    const item = list.find((entry) => entry.id === fileId);
    if (!item) return false;
    this.opener = opts.trigger || null;
    this.restoreFocus = typeof opts.restoreFocus === 'function' ? opts.restoreFocus : null;
    if (this.isOpen) {
      this.items = list;
      this.refresh(list);
      return true;
    }
    this._build();
    this.isOpen = true;
    this.items = list;
    document.addEventListener('keydown', this.onKeydown, true);
    document.body.append(this.overlay);
    this._startItem(item, false);
    this.player.focus();
    return true;
  }

  refresh(items) {
    if (!this.isOpen || !this.current) return false;
    const list = buildPreviewItems(items);
    const current = list.find((entry) => entry.id === this.current.id);
    if (!current) {
      this.close(true);
      return false;
    }
    this.items = list;
    if (current.blob !== this.currentBlob) {
      this._startItem(current, false);
    } else if (current.name !== this.current.name) {
      this.current = current;
    }
    this._sync();
    return true;
  }

  close(restoreFocus = true) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this._clearLoadTimer();
    this._resetSpectrum();
    this.loadId += 1;
    document.removeEventListener('keydown', this.onKeydown, true);
    this._closePort();
    if (this.overlay) {
      this.overlay.remove();
      this.overlay = null;
    }
    this.bars = [];
    const opener = this.opener;
    const restore = this.restoreFocus;
    this.opener = null;
    this.restoreFocus = null;
    this.current = null;
    this.currentBlob = null;
    this.items = [];
    this.playing = false;
    this.wantPlaying = false;
    this.scrubbing = false;
    if (!restoreFocus) return;
    let target = opener && opener.isConnected ? opener : null;
    if (!target && restore) {
      try { target = restore(); } catch { target = null; }
    }
    if (target && typeof target.focus === 'function') {
      try { target.focus(); } catch { /* trigger may have been replaced */ }
    }
  }

  onLocaleChange() {
    if (this.isOpen) this._sync();
  }

  // ------------------------------------------------------------------- DOM

  _build() {
    const close = el('button', { type: 'button', class: 'preview-close', 'aria-label': '', title: '', onclick: () => this.close() },
      el('span', { 'aria-hidden': 'true', text: '×' }),
    );
    const prevBtn = el('button', { type: 'button', class: 'preview-transport preview-prev', 'aria-label': '', title: '', onclick: () => this._step(-1) },
      el('span', { class: 'preview-icon preview-icon-prev', 'aria-hidden': 'true' }),
    );
    const playBtn = el('button', { type: 'button', class: 'preview-transport preview-play', 'aria-label': '', title: '', onclick: () => this._togglePlay() },
      el('span', { class: 'preview-icon preview-icon-play', 'aria-hidden': 'true' }),
      el('span', { class: 'preview-icon preview-icon-pause', 'aria-hidden': 'true' }),
    );
    const nextBtn = el('button', { type: 'button', class: 'preview-transport preview-next', 'aria-label': '', title: '', onclick: () => this._step(1) },
      el('span', { class: 'preview-icon preview-icon-next', 'aria-hidden': 'true' }),
    );
    const bars = [];
    for (let i = 0; i < SPECTRUM_BANDS; i += 1) bars.push(el('span', { class: 'preview-music-bar' }));
    const music = el('div', { class: 'preview-music', 'aria-hidden': 'true' }, ...bars);
    music.style.setProperty('--spectrum-bars', String(SPECTRUM_BANDS));
    const message = el('p', { class: 'preview-message', role: 'status', 'aria-live': 'polite' });
    const frame = el('iframe', {
      class: 'preview-frame',
      sandbox: 'allow-scripts',
      allow: 'autoplay',
      referrerpolicy: 'no-referrer',
      tabindex: '-1',
      'aria-hidden': 'true',
      title: '',
    });
    const stage = el('div', { class: 'preview-stage' }, frame, music, message);
    const title = el('strong', { class: 'preview-title', id: 'preview-dialog-title', 'aria-live': 'polite' });
    const titlebar = el('header', { class: 'preview-titlebar' },
      brandLogo(),
      title,
      close,
    );
    const position = el('span', { class: 'preview-position' });
    const meta = el('div', { class: 'preview-meta' }, position);
    const timeCurrent = el('span', { class: 'preview-time', text: '--:--' });
    const timeDuration = el('span', { class: 'preview-time', text: '--:--' });
    const seek = el('input', { type: 'range', class: 'preview-seek', min: '0', max: String(SEEK_STEPS), step: '1', value: '0', disabled: '' });
    seek.addEventListener('input', () => {
      if (seek.disabled) return;
      this.scrubbing = true;
      this.scrubTime = this._seekFraction() * this.duration;
      this._syncTime();
    });
    seek.addEventListener('change', () => {
      if (seek.disabled) return;
      const time = Math.max(0, Math.min(this.duration, this._seekFraction() * this.duration));
      this.scrubbing = false;
      this.currentTime = time;
      this._send({ type: FRAME_SEEK, time });
      this._syncTime();
    });
    seek.addEventListener('blur', () => {
      if (!this.scrubbing) return;
      this.scrubbing = false;
      this._syncTime();
    });
    const timeline = el('div', { class: 'preview-timeline' }, timeCurrent, seek, timeDuration);
    const controls = el('div', { class: 'preview-controls' },
      el('div', { class: 'preview-transport-group' }, prevBtn, playBtn, nextBtn),
    );
    const player = el('section', {
      class: 'preview-player', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'preview-dialog-title', tabindex: '-1',
    }, titlebar, stage, meta, timeline, controls);
    const overlay = el('div', { class: 'preview-backdrop' }, player);
    overlay.addEventListener('pointerdown', (ev) => {
      if (ev.target === overlay) this.close();
    });
    frame.addEventListener('load', () => this._onFrameLoad());
    this.overlay = overlay;
    this.player = player;
    this.frame = frame;
    this.stage = stage;
    this.bars = bars;
    this.message = message;
    this.title = title;
    this.position = position;
    this.prevBtn = prevBtn;
    this.playBtn = playBtn;
    this.nextBtn = nextBtn;
    this.closeBtn = close;
    this.seek = seek;
    this.timeline = timeline;
    this.timeCurrent = timeCurrent;
    this.timeDuration = timeDuration;
    this.frameReady = false;
    this._closePort();
    // CSP permits this fixed same-origin runner; the sandbox removes its origin.
    frame.src = FRAME_URL;
  }

  _seekFraction() {
    const raw = Number(this.seek?.value);
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.min(1, raw / SEEK_STEPS));
  }

  // --------------------------------------------------------------- runner

  _onFrameLoad() {
    if (!this.isOpen || !this.frame) return;
    this._closePort();
    this.frameReady = true;
    if (typeof MessageChannel !== 'function') {
      this._fail();
      return;
    }
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.port.onmessage = (ev) => this._onFrameMessage(ev.data);
    this.port.start?.();
    try {
      this.frame.contentWindow.postMessage({ type: FRAME_INIT }, '*', [channel.port2]);
    } catch {
      this._fail();
      return;
    }
    if (this.current && this.status === 'loading') this._sendLoad();
  }

  _closePort() {
    if (this.port) {
      this.port.onmessage = null;
      try { this.port.close(); } catch { /* ignore */ }
      this.port = null;
    }
    this.frameReady = false;
  }

  _send(message) {
    if (!this.port || !this.isOpen) return false;
    try {
      this.port.postMessage(message);
      return true;
    } catch {
      this._fail();
      return false;
    }
  }

  _sendLoad() {
    if (!this.current || !this.frameReady) return;
    this.loadId += 1;
    this._clearLoadTimer();
    this._armLoadTimer();
    this._send({ type: FRAME_LOAD, loadId: this.loadId, blob: this.current.blob, kind: this.current.kind });
  }

  _armLoadTimer() {
    const id = this.loadId;
    this.loadTimer = setTimeout(() => {
      this.loadTimer = 0;
      if (this.isOpen && this.status === 'loading' && this.loadId === id) this._fail();
    }, LOAD_TIMEOUT_MS);
  }

  _clearLoadTimer() {
    if (this.loadTimer) {
      clearTimeout(this.loadTimer);
      this.loadTimer = 0;
    }
  }

  _onFrameMessage(message) {
    if (!this.isOpen || !message || typeof message !== 'object' || message.type !== FRAME_EVENT) return;
    if (message.loadId !== this.loadId) return;
    switch (message.event) {
      case EVENT_LOADED:
        if (this.status === 'error') return;
        this.status = 'ready';
        this._clearLoadTimer();
        if (this.pendingAutoplay && this.current?.kind !== 'image') {
          this.pendingAutoplay = false;
          this.wantPlaying = true;
          this.playing = true;
          this._send({ type: FRAME_PLAY });
        } else {
          this.pendingAutoplay = false;
        }
        this._sync();
        this._focusReady();
        return;
      case EVENT_META: {
        if (this.status === 'error') return;
        const duration = Number(message.duration);
        this.duration = Number.isFinite(duration) && duration >= 0 ? duration : 0;
        this.seekable = Boolean(message.seekable && this.duration > 0);
        this._sync();
        return;
      }
      case EVENT_STATE: {
        if (this.status !== 'ready') return;
        const at = Number(message.currentTime);
        if (Number.isFinite(at) && at >= 0) this.currentTime = at;
        const playing = Boolean(message.playing) && !message.ended;
        this.playing = playing;
        if (message.ended) this.wantPlaying = false;
        else if (!this.pendingAutoplay) this.wantPlaying = playing;
        this._sync();
        return;
      }
      case EVENT_SPECTRUM:
        if (this.status !== 'ready' || this.current?.kind !== 'audio' || !this.playing) return;
        if (reducedMotion()) return;
        this.spectrumTargets = normalizeSpectrumLevels(message.bands, SPECTRUM_BANDS);
        this._startSpectrum();
        return;
      case EVENT_ERROR:
      default:
        this._fail();
    }
  }

  _fail() {
    if (!this.isOpen) return;
    this.status = 'error';
    this.playing = false;
    this.wantPlaying = false;
    this.pendingAutoplay = false;
    this.seekable = false;
    this.scrubbing = false;
    this._clearLoadTimer();
    this._resetSpectrum();
    this._sync();
    this._repairFocus();
  }

  // ------------------------------------------------------------- item/state

  _startItem(item, autoplay) {
    this.loadId += 1; // invalidate events from the old item immediately
    this._resetSpectrum();
    this.current = item;
    this.currentBlob = item.blob;
    this.status = 'loading';
    this.playing = false;
    this.wantPlaying = false;
    this.pendingAutoplay = Boolean(autoplay && item.kind !== 'image');
    this.duration = 0;
    this.currentTime = 0;
    this.seekable = false;
    this.scrubbing = false;
    this.scrubTime = 0;
    this._clearLoadTimer();
    if (this.frameReady && this.port) this._sendLoad();
    else this._armLoadTimer();
    this._sync();
    this._repairFocus();
  }

  _step(delta) {
    if (!this.current) return;
    const next = previewNeighbor(this.items, this.current.id, delta);
    if (!next) return;
    const carry = (this.playing || this.wantPlaying) && next.kind !== 'image';
    this._startItem(next, carry);
  }

  _togglePlay() {
    if (!this.current || this.status !== 'ready' || this.current.kind === 'image') return;
    if (this.wantPlaying || this.playing) {
      this.wantPlaying = false;
      this.playing = false;
      this._send({ type: FRAME_PAUSE });
    } else {
      this.wantPlaying = true;
      this.playing = true;
      this._send({ type: FRAME_PLAY });
    }
    this._sync();
  }

  _canPlay() {
    return this.status === 'ready' && this.current && this.current.kind !== 'image';
  }

  _canSeek() {
    return this._canPlay() && this.seekable && this.duration > 0;
  }

  _focusable() {
    if (!this.player) return [];
    return Array.from(this.player.querySelectorAll('button:not([disabled]), input:not([disabled])'))
      .filter((node) => !node.hidden && node.offsetParent !== null);
  }

  _repairFocus() {
    if (!this.isOpen || !this.player) return;
    const active = document.activeElement;
    if (active === this.player || !this.player.contains(active) || active.disabled) this.player.focus();
  }

  _focusReady() {
    if (!this.isOpen || document.activeElement !== this.player) return;
    if (this._canPlay()) this.playBtn.focus();
  }

  _handleKeydown(ev) {
    if (!this.isOpen) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      this.close();
      return;
    }
    if (ev.key === 'Tab') {
      const list = this._focusable();
      const active = document.activeElement;
      if (!list.length) {
        ev.preventDefault();
        this.player.focus();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      if (active === this.player || !this.player.contains(active)) {
        ev.preventDefault();
        (ev.shiftKey ? last : first).focus();
        return;
      }
      if (ev.shiftKey && active === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        first.focus();
      }
      return;
    }
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const target = ev.target;
    const isRange = this.seek && target === this.seek;
    if (!isRange && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      ev.preventDefault();
      this._step(ev.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (ev.key.toLowerCase() === 'k' || (ev.key === ' ' && target === this.player)) {
      ev.preventDefault();
      this._togglePlay();
    }
  }

  // --------------------------------------------------------------- spectrum

  _applySpectrum() {
    for (let i = 0; i < this.bars.length; i += 1) {
      this.bars[i].style.setProperty('--level', (this.spectrumLevels[i] || 0).toFixed(3));
    }
  }

  _resetSpectrum() {
    if (this.spectrumFrame) {
      cancelAnimationFrame(this.spectrumFrame);
      this.spectrumFrame = 0;
    }
    this.spectrumAt = 0;
    this.spectrumLevels.fill(0);
    this.spectrumTargets.fill(0);
    this._applySpectrum();
  }

  _startSpectrum() {
    if (this.spectrumFrame || !this.isOpen || this.current?.kind !== 'audio' || reducedMotion()) return;
    const tick = (now) => {
      this.spectrumFrame = 0;
      if (!this.isOpen || this.current?.kind !== 'audio') return;
      const elapsed = this.spectrumAt ? now - this.spectrumAt : 16;
      this.spectrumAt = now;
      this.spectrumLevels = smoothSpectrumLevels(this.spectrumLevels, this.spectrumTargets, Math.min(elapsed, 100));
      this._applySpectrum();
      if (this.spectrumLevels.some((level) => level > 0.001) || this.spectrumTargets.some((level) => level > 0)) {
        this.spectrumFrame = requestAnimationFrame(tick);
      } else {
        this.spectrumAt = 0;
      }
    };
    this.spectrumFrame = requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- render

  _sync() {
    if (!this.isOpen || !this.player) return;
    const item = this.current;
    const kind = item?.kind || '';
    this.player.dataset.kind = kind;
    this.player.dataset.status = this.status;
    this.player.dataset.playing = String(this.playing && this.status === 'ready');
    this.stage.dataset.kind = kind;
    this.stage.dataset.status = this.status;
    this.title.textContent = item?.name || '';
    const index = item ? this.items.findIndex((entry) => entry.id === item.id) : -1;
    this.position.textContent = index >= 0 ? t('preview.position', { index: index + 1, total: this.items.length }) : '';
    this.position.hidden = index < 0;
    if (item) this.position.title = item.name;

    this.closeBtn.setAttribute('aria-label', t('preview.close'));
    this.closeBtn.title = t('preview.close');
    const hasPrev = Boolean(item && previewNeighbor(this.items, item.id, -1));
    const hasNext = Boolean(item && previewNeighbor(this.items, item.id, 1));
    this.prevBtn.disabled = !hasPrev;
    this.nextBtn.disabled = !hasNext;
    this.prevBtn.setAttribute('aria-label', t('preview.previous'));
    this.prevBtn.title = t('preview.previous');
    this.nextBtn.setAttribute('aria-label', t('preview.next'));
    this.nextBtn.title = t('preview.next');

    const canPlay = this._canPlay();
    this.playBtn.disabled = !canPlay;
    const playing = canPlay && this.playing;
    this.playBtn.dataset.playing = String(playing);
    const playLabel = canPlay ? t(playing ? 'preview.pause' : 'preview.play') : t('preview.playUnavailable');
    this.playBtn.setAttribute('aria-label', playLabel);
    this.playBtn.title = playLabel;

    const audio = kind === 'audio';
    if (!audio || this.status !== 'ready') {
      if (this.spectrumFrame || this.spectrumLevels.some((level) => level > 0) || this.spectrumTargets.some((level) => level > 0)) {
        this._resetSpectrum();
      }
    } else if (!this.playing) {
      this.spectrumTargets.fill(0);
      if (this.spectrumFrame || this.spectrumLevels.some((level) => level > 0)) this._startSpectrum();
    }
    this.timeline.hidden = !audio && kind !== 'video';
    this.message.hidden = this.status === 'ready';
    this.message.textContent = this.status === 'error' ? t('preview.unavailable') : t('preview.loading');
    this.frame.title = item ? t('preview.frameTitle', { file: item.name }) : t('preview.title');
    this._syncTime();
  }

  _syncTime() {
    if (!this.seek) return;
    const canSeek = this._canSeek();
    this.seek.disabled = !canSeek;
    const total = this.duration;
    const at = this.scrubbing ? this.scrubTime : this.currentTime;
    const bounded = total > 0 ? Math.max(0, Math.min(total, at)) : 0;
    this.seek.value = String(total > 0 ? Math.round((bounded / total) * SEEK_STEPS) : 0);
    this.seek.setAttribute('aria-label', t('preview.seek'));
    this.seek.setAttribute('aria-valuetext', t('preview.seekValue', {
      current: formatClock(bounded), duration: formatClock(total),
    }));
    this.timeCurrent.textContent = formatClock(total > 0 ? bounded : 0);
    this.timeDuration.textContent = total > 0 ? formatClock(total) : '--:--';
  }
}
