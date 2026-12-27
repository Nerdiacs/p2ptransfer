// Low-cost abstract flow-field background. The app scene receives aggregate
// numbers only (never names, IDs, keys or hashes); the landing scene is a
// seeded decorative animation with no data inputs. Both share visibility
// gating and paint only while rendered on screen.
import { buildScene, sceneLaneCount, scenePulseCount } from './scene.js';
import {
  ambientPointFade,
  ambientRibbonOffset,
  buildAmbientScene,
  sampleAmbientLane,
  sampleAmbientPoint,
} from './ambient.js';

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
const AMBIENT_COLORS = [ACCENT, TYPE_COLORS.image, TYPE_COLORS.media, TYPE_COLORS.document];
const AMBIENT_HIGHLIGHT_COLORS = AMBIENT_COLORS.map((color) => mix(color, INK, 0.35));
const TAU = Math.PI * 2;
const FRAME_MS = 100;
const AMBIENT_FRAME_MS = 33;
const MAX_FRAME_DT = 0.25;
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
    this.ambient = null;
    this.visible = false;
    this.animate = false;
    this.time = 0;
    this.timer = null;
    this.raf = null;
    this.pendingFrame = null;
    this.resizeTimer = null;
    this.resizeDirty = true;
    this.intersecting = false;
    this.destroyed = false;
    this.lastTick = 0;
    this.lastRaf = 0;
    this.lastPaint = 0;
    this.w = 1;
    this.h = 1;
    this.reducedMq = mediaQuery('(prefers-reduced-motion: reduce)');
    this.coveredMq = mediaQuery('(max-width: 1180px), (max-height: 760px), (pointer: coarse)');
    this.reduced = Boolean(this.reducedMq?.matches);
    this.onResize = () => {
      if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = null;
        if (this.destroyed) return;
        this.resizeDirty = true;
        this.sync();
      }, 120);
    };
    this.onVisibility = () => {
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
      if (typeof IntersectionObserver === 'function') {
        this.observer = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          this.intersecting = Boolean(entry.isIntersecting && entry.intersectionRatio > 0);
          this.sync();
        }, { threshold: 0 });
        this.observer.observe(this.canvas);
      } else {
        this.intersecting = true;
      }
      this.sync();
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
    this.resizeDirty = false;
  }

  /** @param {object} aggregate see scene.js buildScene */
  set(aggregate = {}) {
    this.ambient = null;
    this.scene = buildScene(aggregate);
    this.sync();
  }

  /**
   * Switch to a decorative landing scene. The optional seed exists for
   * deterministic tests; normal callers omit it and get a fresh composition.
   * @param {number} [seed]
   */
  setAmbient(seed) {
    this.time = 0;
    this.ambient = buildAmbientScene(seed, AMBIENT_COLORS.length);
    this.sync();
  }

  covered() {
    return document.body?.classList.contains('page-app') && Boolean(this.coveredMq?.matches);
  }

  canvasRendered() {
    const canvas = this.canvas;
    if (!canvas?.isConnected) return false;
    const view = canvas.ownerDocument?.defaultView;
    if (!view) return false;
    const style = view.getComputedStyle(canvas);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const opacity = Number.parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return false;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const viewportW = view.innerWidth || canvas.ownerDocument.documentElement?.clientWidth || 0;
    const viewportH = view.innerHeight || canvas.ownerDocument.documentElement?.clientHeight || 0;
    return rect.right > 0 && rect.bottom > 0 && rect.left < viewportW && rect.top < viewportH;
  }

  sync() {
    if (!this.ctx || this.destroyed) return;
    const canvasVisible = this.intersecting && this.canvasRendered();
    this.visible = canvasVisible && !document.hidden && !this.covered();
    this.animate = this.visible && !this.reduced && Boolean(this.ambient || this.scene.active);
    if (this.visible && this.resizeDirty) this.resize();
    if (this.animate) {
      this.cancelDraw();
      if (this.ambient) {
        this.stopTransferTimer();
        this.startAmbientLoop();
      } else {
        this.stopAmbientLoop();
        this.startTransferTimer();
      }
      return;
    }
    this.stopAnimation();
    if (this.visible) this.requestDraw();
    else this.cancelDraw();
  }

  startAmbientLoop() {
    if (this.raf !== null || this.destroyed) return;
    this.lastRaf = 0;
    this.lastPaint = 0;
    const tick = (now) => {
      this.raf = null;
      if (this.destroyed || !this.animate || !this.ambient) return;
      if (this.lastRaf > 0) {
        const dt = Math.min(MAX_FRAME_DT, Math.max(0, (now - this.lastRaf) / 1000));
        this.time += dt * this.ambient.speed;
      }
      this.lastRaf = now;
      if (this.lastPaint === 0 || now - this.lastPaint >= AMBIENT_FRAME_MS) {
        this.lastPaint = now;
        this.draw();
      }
      if (!this.destroyed && this.animate && this.ambient) {
        this.raf = requestAnimationFrame(tick);
      }
    };
    this.raf = requestAnimationFrame(tick);
  }

  stopAmbientLoop() {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.lastRaf = 0;
    this.lastPaint = 0;
  }

  startTransferTimer() {
    if (this.timer !== null || this.destroyed) return;
    this.lastTick = 0;
    const tick = () => {
      this.timer = null;
      if (this.destroyed || !this.animate || this.ambient) return;
      const now = performance.now();
      const dt = this.lastTick ? Math.min(0.3, (now - this.lastTick) / 1000) : FRAME_MS / 1000;
      this.lastTick = now;
      const pace = 0.45 + this.scene.speedScale * 1.1 + this.scene.clientScale * 0.25;
      this.time += dt * pace;
      this.draw();
      if (!this.destroyed && this.animate && !this.ambient) {
        this.timer = setTimeout(tick, FRAME_MS);
      }
    };
    this.timer = setTimeout(tick, FRAME_MS);
  }

  stopTransferTimer() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.lastTick = 0;
  }

  stopAnimation() {
    this.stopAmbientLoop();
    this.stopTransferTimer();
  }

  cancelDraw() {
    if (this.pendingFrame !== null) cancelAnimationFrame(this.pendingFrame);
    this.pendingFrame = null;
  }

  requestDraw() {
    if (!this.ctx || this.destroyed || this.pendingFrame !== null) return;
    if (!this.visible) return;
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = null;
      if (!this.destroyed && this.visible) this.draw();
    });
  }

  paintSurface(washA, washB, alphaA, alphaB) {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#080c14';
    ctx.fillRect(0, 0, W, H);
    const wash = ctx.createLinearGradient(0, 0, W, H);
    wash.addColorStop(0, rgba(washA, alphaA));
    wash.addColorStop(0.46, 'rgba(8,12,20,0)');
    wash.addColorStop(1, rgba(washB, alphaB));
    ctx.fillStyle = wash;
    ctx.fillRect(0, 0, W, H);
  }

  paintGrid(alpha) {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(INK, alpha);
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
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const time = this.reduced ? 0 : this.time;
    if (this.ambient) this.drawAmbient(time);
    else this.drawTransfer(time);
  }

  drawAmbient(time) {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    const scene = this.ambient;

    this.paintSurface(
      AMBIENT_COLORS[scene.washA], AMBIENT_COLORS[scene.washB],
      scene.washAlphaA, scene.washAlphaB,
    );

    for (const ribbon of scene.ribbons) {
      const centerY = H * (ribbon.y - 0.5 + ambientRibbonOffset(ribbon, time));
      ctx.save();
      ctx.translate(W * 0.5, H * 0.5);
      ctx.rotate(ribbon.angle);
      ctx.fillStyle = rgba(AMBIENT_COLORS[ribbon.color], ribbon.alpha);
      ctx.fillRect(-W * 0.85, centerY - H * ribbon.height * 0.5, W * 1.7, H * ribbon.height);
      ctx.restore();
    }

    this.paintGrid(scene.gridAlpha);

    const samples = W < 560 ? 26 : 42;
    for (const lane of scene.lanes) {
      const color = AMBIENT_COLORS[lane.color];
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const u = i / samples;
        const y = H * (lane.y + sampleAmbientLane(lane, u, time));
        if (i === 0) ctx.moveTo(0, y);
        else ctx.lineTo(u * W, y);
      }
      ctx.lineWidth = lane.width;
      ctx.strokeStyle = rgba(color, lane.alpha);
      ctx.stroke();
      if (lane.highlight) {
        ctx.lineWidth = Math.max(0.6, lane.width * 0.45);
        ctx.strokeStyle = rgba(AMBIENT_HIGHLIGHT_COLORS[lane.color], lane.alpha * 0.75);
        ctx.stroke();
      }
    }

    const pointScale = W < 560 ? 0.82 : 1;
    for (const point of scene.points) {
      const u = sampleAmbientPoint(point, time);
      const fade = ambientPointFade(u);
      if (fade < 0.01) continue;
      const lane = scene.lanes[point.lane];
      const y = H * (lane.y + sampleAmbientLane(lane, u, time));
      ctx.beginPath();
      ctx.arc(u * W, y, point.size * pointScale, 0, TAU);
      ctx.fillStyle = rgba(AMBIENT_COLORS[point.color], point.alpha * fade);
      ctx.fill();
    }
  }

  drawTransfer(time) {
    const ctx = this.ctx;
    const W = this.w;
    const H = this.h;
    const scene = this.scene;
    const idle = scene.mode === 'idle';
    const accent = scene.mode === 'error' ? RUST : scene.mode === 'paused' ? AMBER : typeColor(scene, 0);
    const washA = idle ? 0.055 : 0.075 + scene.sizeScale * 0.03;
    const washB = idle ? 0.035 : 0.05;

    this.paintSurface(accent, typeColor(scene, 2), washA, washB);

    // Broad, quiet diagonal bands: the main abstract field, not a card motif.
    ctx.save();
    ctx.translate(W * 0.5, H * 0.5);
    ctx.rotate(-0.34);
    ctx.fillStyle = rgba(accent, 0.025 + scene.sizeScale * 0.02);
    ctx.fillRect(-W * 0.8, -H * (0.12 + scene.sizeScale * 0.13), W * 1.6, H * (0.24 + scene.sizeScale * 0.26));
    ctx.fillStyle = rgba(INK, 0.018);
    ctx.fillRect(-W * 0.8, H * 0.28, W * 1.6, H * 0.06);
    ctx.restore();

    // Fine structural grid keeps the composition modern and technical.
    this.paintGrid(0.035);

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
    this.stopAnimation();
    this.cancelDraw();
    if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    this.observer?.disconnect();
    this.observer = null;
    window.removeEventListener('resize', this.onResize);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reducedMq?.removeEventListener?.('change', this.onMotion);
    this.coveredMq?.removeEventListener?.('change', this.onMotion);
  }
}
