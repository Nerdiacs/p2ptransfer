// Low-cost abstract flow-field background. It only receives aggregate numbers
// (never names, IDs, keys or hashes) and paints a static image when idle.
import { buildScene, sceneLaneCount, scenePulseCount } from './scene.js';

const TYPE_COLORS = {
  image: [106, 169, 255],
  document: [164, 180, 204],
  media: [110, 201, 255],
  archive: [196, 177, 110],
  other: [117, 134, 156],
};
const ACCENT = [25, 118, 252];
const INK = [237, 243, 255];
const RUST = [217, 119, 87];
const AMBER = [224, 190, 105];
const FRAME_MS = 100;
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 720;

function rgba(c, a) {
  return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
}

function frac(v) {
  return v - Math.floor(v);
}

function hash(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function typeColor(scene, index) {
  const shares = scene.mixShare;
  const keys = ['image', 'document', 'media', 'archive', 'other'];
  const total = keys.reduce((sum, key) => sum + shares[key], 0);
  if (!(total > 0) || (scene.files === 0 && scene.mode === 'idle')) return ACCENT;
  let pick = frac((index + 1) * 0.61803398875 + 0.17) * total;
  for (const key of keys) {
    pick -= shares[key];
    if (pick <= 0) return TYPE_COLORS[key];
  }
  return TYPE_COLORS.other;
}

function mediaQuery(query) {
  return typeof matchMedia === 'function' ? matchMedia(query) : null;
}

export class FieldBackground {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext?.('2d', { alpha: false }) ?? null;
    this.scene = buildScene({ mode: 'idle' });
    this.time = 0;
    this.timer = null;
    this.pendingFrame = 0;
    this.resizeTimer = null;
    this.destroyed = false;
    this.lastTick = 0;
    this.w = 1;
    this.h = 1;
    this.reducedMq = mediaQuery('(prefers-reduced-motion: reduce)');
    this.coveredMq = mediaQuery('(max-width: 1180px), (max-height: 760px), (pointer: coarse)');
    this.reduced = Boolean(this.reducedMq?.matches);
    this.onResize = () => {
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = null;
        this.resize();
        this.requestDraw();
      }, 120);
    };
    this.onVisibility = () => {
      this.lastTick = 0;
      this.sync();
    };
    this.onMotion = () => {
      this.reduced = Boolean(this.reducedMq?.matches);
      this.sync();
    };
    if (this.ctx) {
      window.addEventListener('resize', this.onResize, { passive: true });
      document.addEventListener('visibilitychange', this.onVisibility);
      this.reducedMq?.addEventListener?.('change', this.onMotion);
      this.coveredMq?.addEventListener?.('change', this.onMotion);
      this.resize();
      this.requestDraw();
    }
  }

  resize() {
    if (!this.ctx) return;
    const cssW = Math.max(1, window.innerWidth || 1);
    const cssH = Math.max(1, window.innerHeight || 1);
    const scale = Math.min(0.5, MAX_WIDTH / cssW, MAX_HEIGHT / cssH);
    this.w = Math.max(1, Math.round(cssW * scale));
    this.h = Math.max(1, Math.round(cssH * scale));
    this.canvas.width = this.w;
    this.canvas.height = this.h;
  }

  /** @param {object} aggregate see scene.js buildScene */
  set(aggregate = {}) {
    this.scene = buildScene(aggregate);
    if (this.timer) {
      if (!this.shouldAnimate()) this.stopTimer();
    } else if (this.shouldAnimate()) {
      this.startTimer();
    }
    this.requestDraw();
  }

  covered() {
    return document.body?.classList.contains('page-app') && Boolean(this.coveredMq?.matches);
  }

  shouldAnimate() {
    return Boolean(
      this.ctx && this.scene.active && !this.reduced && !document.hidden && !this.covered(),
    );
  }

  sync() {
    if (this.shouldAnimate()) this.startTimer();
    else this.stopTimer();
    this.requestDraw();
  }

  startTimer() {
    if (this.timer || this.destroyed) return;
    this.lastTick = 0;
    const tick = (now) => {
      this.timer = null;
      if (this.destroyed || !this.shouldAnimate()) return;
      const dt = this.lastTick ? Math.min(0.3, (now - this.lastTick) / 1000) : FRAME_MS / 1000;
      this.lastTick = now;
      const pace = 0.45 + this.scene.speedScale * 1.1 + this.scene.clientScale * 0.25;
      this.time += dt * pace;
      this.draw();
      this.timer = setTimeout(() => tick(performance.now()), FRAME_MS);
    };
    this.timer = setTimeout(() => tick(performance.now()), FRAME_MS);
  }

  stopTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.lastTick = 0;
  }

  requestDraw() {
    if (!this.ctx || this.destroyed || this.pendingFrame) return;
    if (this.covered()) return;
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = 0;
      if (!this.destroyed && !this.covered()) this.draw();
    });
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const W = this.w;
    const H = this.h;
    const scene = this.scene;
    const time = this.reduced ? 0 : this.time;
    const idle = scene.mode === 'idle';

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#080c14';
    ctx.fillRect(0, 0, W, H);

    // Broad, quiet diagonal bands: the main abstract field, not a card motif.
    const accent = scene.mode === 'error' ? RUST : scene.mode === 'paused' ? AMBER : typeColor(scene, 0);
    const wash = ctx.createLinearGradient(0, 0, W, H);
    wash.addColorStop(0, rgba(accent, idle ? 0.055 : 0.075 + scene.sizeScale * 0.03));
    wash.addColorStop(0.46, 'rgba(8,12,20,0)');
    wash.addColorStop(1, rgba(typeColor(scene, 2), idle ? 0.035 : 0.05));
    ctx.fillStyle = wash;
    ctx.fillRect(0, 0, W, H);

    ctx.save();
    ctx.translate(W * 0.5, H * 0.5);
    ctx.rotate(-0.34);
    ctx.fillStyle = rgba(accent, 0.025 + scene.sizeScale * 0.02);
    ctx.fillRect(-W * 0.8, -H * (0.12 + scene.sizeScale * 0.13), W * 1.6, H * (0.24 + scene.sizeScale * 0.26));
    ctx.fillStyle = rgba(INK, 0.018);
    ctx.fillRect(-W * 0.8, H * 0.28, W * 1.6, H * 0.06);
    ctx.restore();

    // Fine structural grid keeps the composition modern and technical.
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(INK, 0.035);
    ctx.beginPath();
    for (let i = 1; i < 6; i++) {
      const y = (H * i) / 6;
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
    }
    for (let i = 1; i < 9; i++) {
      const x = (W * i) / 9;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
    }
    ctx.stroke();

    const lanes = sceneLaneCount(scene);
    const samples = W < 560 ? 26 : 42;
    const progress = scene.progress;
    const ampBase = H * (0.035 + scene.sizeScale * 0.07 + scene.clientScale * 0.025);
    const activeLanes = Math.min(lanes, Math.max(scene.mode === 'idle' ? 2 : 0, Math.ceil(lanes * Math.max(progress, 0.08))));

    for (let lane = 0; lane < lanes; lane++) {
      const color = typeColor(scene, lane);
      const phase = lane * 0.71 + (scene.active || !idle ? time * (0.35 + lane * 0.018) : 0);
      const yBase = H * (0.1 + ((lane + 0.5) / lanes) * 0.8);
      const amp = ampBase * (0.55 + hash(lane + 3) * 0.9);
      const waves = 1 + (lane % 4) * 0.35;
      const points = [];
      for (let i = 0; i <= samples; i++) {
        const u = i / samples;
        const y = yBase
          + Math.sin(u * Math.PI * 2 * waves + phase + lane * 0.4) * amp
          + Math.sin(u * Math.PI * 3.2 - phase * 0.73 + hash(lane)) * amp * 0.3;
        points.push([u * W, y]);
      }
      const strokePath = (from, to) => {
        const start = Math.max(0, Math.floor(from * samples));
        const end = Math.min(samples, Math.ceil(to * samples));
        if (end <= start) return;
        ctx.beginPath();
        ctx.moveTo(points[start][0], points[start][1]);
        for (let i = start + 1; i <= end; i++) ctx.lineTo(points[i][0], points[i][1]);
        ctx.stroke();
      };
      ctx.lineWidth = 0.8 + (lane % 3) * 0.35 + scene.clientScale * 0.5;
      ctx.strokeStyle = rgba(color, idle ? 0.11 : 0.12 + scene.fileScale * 0.045);
      strokePath(0, 1);
      if (lane < activeLanes || scene.mode === 'complete' || scene.mode === 'paused' || scene.mode === 'error') {
        const shown = scene.mode === 'complete' ? 1 : Math.max(0.035, progress);
        ctx.lineWidth = 1.1 + scene.clientScale * 0.8;
        ctx.strokeStyle = rgba(mix(color, ACCENT, 0.45), scene.mode === 'error' ? 0.28 : 0.42 + scene.fileScale * 0.16);
        strokePath(0, shown);
      }
    }

    // Pulses flow only while there is actual activity; density/speed reflect
    // throughput, count reflects file size and file count.
    if (!idle && !this.reduced) {
      const pulses = scenePulseCount(scene);
      const speed = scene.active ? 0.018 + scene.speedScale * 0.11 : 0;
      for (let i = 0; i < pulses; i++) {
        const lane = Math.floor(hash(i + 11) * lanes);
        const direction = i % 2 ? 1 : -1;
        const travel = hash(i + 23) * 0.9 + time * speed * direction * (0.7 + scene.fileScale * 0.6);
        const u = frac(travel);
        if (scene.mode === 'paused' && i % 3 !== 0) continue;
        const yBase = H * (0.1 + ((lane + 0.5) / lanes) * 0.8);
        const amp = ampBase * (0.55 + hash(lane + 3) * 0.9);
        const phase = lane * 0.71 + (scene.active ? time * (0.35 + lane * 0.018) : 0);
        const waves = 1 + (lane % 4) * 0.35;
        const y = yBase
          + Math.sin(u * Math.PI * 2 * waves + phase + lane * 0.4) * amp
          + Math.sin(u * Math.PI * 3.2 - phase * 0.73 + hash(lane)) * amp * 0.3;
        const color = mix(typeColor(scene, lane + i), ACCENT, 0.35);
        const radius = (W < 560 ? 0.9 : 1.2) + scene.speedScale * 1.1 + (i % 3 === 0 ? 0.5 : 0);
        ctx.fillStyle = rgba(color, scene.mode === 'paused' ? 0.25 : 0.55);
        ctx.fillRect(u * W - radius, y - radius, radius * 2, radius * 2);
      }
    }

    // One marker per connected client, anchored left, so client count reads
    // even when several lanes overlap.
    if (scene.clients > 0) {
      const count = Math.min(scene.clients, 20);
      for (let i = 0; i < count; i++) {
        const x = W * 0.035 + (i % 5) * (W * 0.011);
        const y = H * (0.2 + Math.floor(i / 5) * 0.14);
        ctx.fillStyle = rgba(i === count - 1 ? ACCENT : INK, 0.55);
        ctx.fillRect(x, y, W < 560 ? 3 : 5, W < 560 ? 3 : 5);
      }
    }

    if (scene.mode === 'error') {
      ctx.fillStyle = rgba(RUST, 0.06);
      ctx.fillRect(0, 0, W, H);
    }
    if (scene.mode === 'paused') {
      ctx.fillStyle = rgba(AMBER, 0.035);
      ctx.fillRect(0, 0, W, H);
    }

    // Bottom edge echoes overall progress without becoming a UI bar.
    if (!idle && progress > 0) {
      ctx.fillStyle = rgba(scene.mode === 'error' ? RUST : ACCENT, 0.16);
      ctx.fillRect(0, H - Math.max(2, H * 0.006), W * progress, Math.max(2, H * 0.006));
    }
  }

  dispose() {
    this.destroyed = true;
    this.stopTimer();
    if (this.pendingFrame) cancelAnimationFrame(this.pendingFrame);
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    window.removeEventListener('resize', this.onResize);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reducedMq?.removeEventListener?.('change', this.onMotion);
    this.coveredMq?.removeEventListener?.('change', this.onMotion);
  }
}
