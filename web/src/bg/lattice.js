// Dynamic "neon memory lattice" background. It visualizes only aggregate app
// state (mode, progress, peer presence); it never receives filenames or keys.
const PALETTE = {
  cyan: [92, 225, 230],
  magenta: [255, 79, 216],
  amber: [255, 200, 87],
  lime: [124, 255, 203],
  red: [255, 92, 122],
  white: [235, 244, 255],
};

const MODE_STYLE = {
  idle: { a: PALETTE.cyan, b: PALETTE.cyan, speed: 0.45, glow: 0.35 },
  waiting: { a: PALETTE.cyan, b: PALETTE.cyan, speed: 0.8, glow: 0.45 },
  joining: { a: PALETTE.cyan, b: PALETTE.cyan, speed: 0.9, glow: 0.45 },
  verifying: { a: PALETTE.amber, b: PALETTE.white, speed: 1.5, glow: 0.62 },
  connecting: { a: PALETTE.cyan, b: PALETTE.amber, speed: 1.25, glow: 0.55 },
  transferring: { a: PALETTE.cyan, b: PALETTE.magenta, speed: 1.15, glow: 0.68 },
  paused: { a: PALETTE.amber, b: PALETTE.amber, speed: 0.25, glow: 0.36 },
  complete: { a: PALETTE.lime, b: PALETTE.magenta, speed: 0.55, glow: 0.76 },
  error: { a: PALETTE.red, b: PALETTE.magenta, speed: 1.8, glow: 0.55 },
};

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function frac(v) { return v - Math.floor(v); }
function hash2(x, y, z) {
  const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return s - Math.floor(s);
}
function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function rgba(c, a) { return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`; }
function reduceMotionQuery() {
  return typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
}

export class LatticeBackground {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext?.('2d', { alpha: false }) ?? null;
    this.w = 1; this.h = 1; this.dpr = 1;
    this.mode = 'idle';
    this.targetProgress = 0;
    this.progress = 0;
    this.peers = 0;
    this.activity = 0;
    this.targetActivity = 0;
    this.flash = 0;
    this.time = 0;
    this.last = 0;
    this.raf = 0;
    this.running = false;
    this.mq = reduceMotionQuery();
    this.reduced = Boolean(this.mq?.matches);
    this._onResize = () => { this.resize(); this.draw(); };
    this._onVisibility = () => { this.last = 0; };
    this._onMotion = () => { this.reduced = Boolean(this.mq?.matches); this.restart(); };
    if (this.ctx) {
      window.addEventListener('resize', this._onResize);
      document.addEventListener('visibilitychange', this._onVisibility);
      this.mq?.addEventListener?.('change', this._onMotion);
      this.resize();
      this.start();
    }
  }

  resize() {
    if (!this.ctx) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = Math.max(1, window.innerWidth);
    this.h = Math.max(1, window.innerHeight);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
  }

  set(next = {}) {
    if (typeof next.mode === 'string' && MODE_STYLE[next.mode]) {
      if (next.mode !== this.mode && (next.mode === 'complete' || next.mode === 'error' || next.mode === 'verifying')) this.flash = 1;
      this.mode = next.mode;
    }
    if (typeof next.progress === 'number' && Number.isFinite(next.progress)) this.targetProgress = clamp(next.progress, 0, 1);
    if (typeof next.peers === 'number') this.peers = clamp(next.peers, 0, 2);
    if (typeof next.activity === 'number') this.targetActivity = clamp(next.activity, 0, 1);
    if (this.reduced) this.draw();
  }

  start() {
    if (!this.ctx || this.running || this.reduced) return;
    this.running = true;
    this.last = 0;
    const frame = (ts) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(frame);
      if (document.hidden) return;
      const dt = this.last ? Math.min(0.05, (ts - this.last) / 1000) : 0.016;
      this.last = ts;
      this.time += dt;
      const ease = 1 - Math.pow(0.002, dt);
      this.progress += (this.targetProgress - this.progress) * Math.min(1, ease * 0.85);
      this.activity += (this.targetActivity - this.activity) * Math.min(1, dt * 3);
      this.flash = Math.max(0, this.flash - dt * 1.25);
      this.draw();
    };
    this.raf = requestAnimationFrame(frame);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  restart() {
    this.stop();
    if (this.reduced) this.draw();
    else this.start();
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const W = this.w, H = this.h;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';

    const style = MODE_STYLE[this.mode] ?? MODE_STYLE.idle;
    const t = this.reduced ? 0 : this.time;
    const speed = style.speed * (0.45 + this.activity * 0.9);
    const progress = this.reduced ? this.targetProgress : this.progress;

    // Deep space gradient
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#04060d');
    bg.addColorStop(0.52, '#080b18');
    bg.addColorStop(1, '#0e0819');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Ambient color pools
    ctx.globalCompositeOperation = 'lighter';
    const glow = style.glow * (0.72 + 0.28 * Math.sin(t * speed * 0.7));
    let g = ctx.createRadialGradient(W * 0.2, H * 0.14, 0, W * 0.2, H * 0.14, Math.max(W, H) * 0.55);
    g.addColorStop(0, rgba(style.a, 0.2 * glow));
    g.addColorStop(0.5, rgba(style.a, 0.05 * glow));
    g.addColorStop(1, rgba(style.a, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    g = ctx.createRadialGradient(W * 0.84, H * 0.74, 0, W * 0.84, H * 0.74, Math.max(W, H) * 0.55);
    g.addColorStop(0, rgba(style.b, 0.17 * glow));
    g.addColorStop(0.55, rgba(style.b, 0.04 * glow));
    g.addColorStop(1, rgba(style.b, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Drifting data dust (decorative, deterministic)
    const dustCount = W < 700 ? 26 : 48;
    for (let i = 0; i < dustCount; i++) {
      const seed = hash2(i, 7, 3);
      const px = frac(seed + t * (0.003 + seed * 0.006) * (i % 2 ? 1 : -1)) * W;
      const py = frac(hash2(i, 13, 9) + t * 0.004 * (0.4 + seed)) * H;
      const alpha = 0.12 + 0.25 * Math.abs(Math.sin(t * 0.5 + i));
      ctx.fillStyle = rgba(i % 3 === 0 ? style.b : style.a, alpha);
      ctx.beginPath();
      ctx.arc(px, py + Math.sin(t * 0.3 + i) * 8, 0.8 + seed * 1.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Memory lattice
    const compact = W < 720;
    const cols = compact ? 12 : 20;
    const rows = compact ? 8 : 10;
    const baseW = compact ? clamp(W / 15, 18, 30) : clamp(W / 25, 26, 50);
    const cx = W * 0.5;
    const cy = H * (compact ? 0.62 : 0.58);
    const totalCells = cols * rows;
    const progressCells = progress * totalCells;
    const scan = frac(t * 0.12 * speed) * cols;
    const pause = this.mode === 'paused';
    const isError = this.mode === 'error';
    const fillMode = this.mode === 'transferring' || this.mode === 'complete' || pause;

    for (let r = 0; r < rows; r++) {
      const depth = rows > 1 ? r / (rows - 1) : 0.5;
      const scale = 0.68 + 0.46 * depth;
      const tw = baseW * scale;
      const th = tw * 0.46;
      for (let c = 0; c < cols; c++) {
        const wave = Math.sin(c * 0.58 + r * 0.66 - t * speed * 1.1) * 0.5 + 0.5;
        const x = cx + (c - (cols - 1) / 2) * tw * 1.18 + (r - (rows - 1) / 2) * tw * 0.2;
        const y = cy + (r - (rows - 1) / 2) * th * 1.62 + Math.sin(c * 0.3 + t * speed * 0.7) * (compact ? 3 : 6);
        const order = r * cols + c + 0.5;
        const noise = hash2(c, r, Math.floor(t * (4 + speed * 2))) < 0.1 + this.activity * 0.05;
        const colMix = cols > 1 ? c / (cols - 1) : 0;
        let color = mix(style.a, style.b, colMix);
        let alpha = 0.035 + wave * 0.04;
        let filled = false;
        let frontier = false;
        let errGlitch = false;

        if (isError) {
          errGlitch = hash2(c, r, Math.floor(t * 8)) < 0.18;
          alpha = errGlitch ? 0.35 : 0.05;
          if (errGlitch) color = mix(PALETTE.red, PALETTE.magenta, hash2(c, r, 2));
        } else if (fillMode) {
          if (order <= progressCells) {
            filled = true;
            const d = progressCells - order;
            frontier = d < 5;
            alpha = frontier ? 0.85 : 0.26 + wave * 0.2;
            if (pause) { color = mix(PALETTE.amber, color, 0.25); alpha *= 0.62; }
          } else if (order <= progressCells + 7) {
            frontier = true;
            alpha = 0.28 + 0.4 * wave;
          } else if (noise) {
            color = mix(color, PALETTE.white, 0.55);
            alpha = 0.2 + 0.2 * hash2(c, r, Math.floor(t * 9));
          }
        } else if (this.mode === 'verifying') {
          const pulse = 0.5 + 0.5 * Math.sin(t * 3.2 + (c + r) * 0.55);
          alpha = 0.05 + pulse * 0.17;
          if ((c + r) % 2 === 0) color = mix(PALETTE.amber, PALETTE.white, pulse);
        } else if (this.mode === 'waiting' || this.mode === 'joining' || this.mode === 'connecting') {
          const d = Math.min(Math.abs(c - scan), Math.abs(c - ((scan + cols * 0.5) % cols)));
          const scanBoost = Math.exp(-d * d * 0.25);
          alpha += scanBoost * 0.28;
          if (scanBoost > 0.55) color = mix(color, PALETTE.white, 0.45);
          if (noise) alpha += 0.12;
        } else {
          if (noise) { alpha += 0.14; color = mix(color, PALETTE.white, 0.4); }
        }

        // Diamond tile with an inner highlight for a crystalline memory-cell look.
        ctx.beginPath();
        ctx.moveTo(x, y - th * 0.5);
        ctx.lineTo(x + tw * 0.5, y);
        ctx.lineTo(x, y + th * 0.5);
        ctx.lineTo(x - tw * 0.5, y);
        ctx.closePath();
        ctx.fillStyle = rgba(color, clamp(alpha, 0, 1));
        if (filled || frontier) {
          ctx.shadowColor = rgba(color, pause ? 0.3 : 0.75);
          ctx.shadowBlur = frontier ? 16 : 8;
        } else {
          ctx.shadowBlur = 0;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
        if (filled || frontier) {
          ctx.strokeStyle = rgba(mix(color, PALETTE.white, 0.35), frontier ? 0.65 : 0.32);
          ctx.lineWidth = 1;
          ctx.stroke();
          const ix = tw * 0.2, iy = th * 0.2;
          ctx.beginPath();
          ctx.moveTo(x, y - iy);
          ctx.lineTo(x + ix, y);
          ctx.lineTo(x, y + iy);
          ctx.lineTo(x - ix, y);
          ctx.closePath();
          ctx.fillStyle = rgba(mix(color, PALETTE.white, 0.6), frontier ? 0.42 : 0.15);
          ctx.fill();
        }
      }
    }

    // Two peer beacons and the channel between them
    const orbY = H * (compact ? 0.2 : 0.24);
    const gap = compact ? 54 : 96;
    const left = cx - gap, right = cx + gap;
    const pulse = 0.5 + 0.5 * Math.sin(t * 2.2);
    const two = this.peers >= 2 || ['verifying', 'connecting', 'transferring', 'paused', 'complete', 'error'].includes(this.mode);
    const beacon = (x, color, r) => {
      const gr = ctx.createRadialGradient(x, orbY, 0, x, orbY, r * 4.2);
      gr.addColorStop(0, rgba(PALETTE.white, 0.9));
      gr.addColorStop(0.3, rgba(color, 0.75));
      gr.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = gr;
      ctx.beginPath();
      ctx.arc(x, orbY, r * 4.2, 0, Math.PI * 2);
      ctx.fill();
    };
    if (!two) {
      const bob = Math.sin(t * 1.2) * 3;
      beacon(cx, style.a, 5.2 + pulse * 1.2);
      ctx.strokeStyle = rgba(style.a, 0.16 + 0.12 * pulse);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, orbY + bob, 20 + pulse * 18, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const broken = this.mode === 'error';
      const dim = this.mode === 'paused';
      let lineColor = this.mode === 'verifying' ? PALETTE.amber : this.mode === 'complete' ? PALETTE.lime : style.a;
      ctx.save();
      ctx.strokeStyle = rgba(lineColor, broken ? 0.12 : dim ? 0.22 : 0.45);
      ctx.lineWidth = 1.4;
      if (broken) ctx.setLineDash([4, 9]);
      else if (dim) ctx.setLineDash([2, 8]);
      ctx.beginPath();
      ctx.moveTo(left, orbY);
      const segs = 28;
      for (let i = 1; i <= segs; i++) {
        const u = i / segs;
        const x = left + (right - left) * u;
        const arch = Math.sin(u * Math.PI) * (broken ? 0 : 5);
        const jitter = broken ? (hash2(i, Math.floor(t * 10), 1) - 0.5) * 14 : Math.sin(u * 14 - t * 4) * 1.5;
        ctx.lineTo(x, orbY + arch + jitter);
      }
      ctx.stroke();
      ctx.restore();
      if (!broken && this.mode !== 'verifying') {
        const packetColor = this.mode === 'complete' ? PALETTE.lime : PALETTE.white;
        const packetCount = this.mode === 'paused' ? 2 : 5;
        for (let i = 0; i < packetCount; i++) {
          const u = frac(t * (0.2 + speed * 0.32) + i / packetCount);
          const px = left + (right - left) * u;
          const alpha = Math.sin(u * Math.PI);
          ctx.fillStyle = rgba(packetColor, 0.55 * alpha);
          ctx.beginPath();
          ctx.arc(px, orbY - Math.sin(u * Math.PI) * 5, 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      beacon(left, style.a, 4.8 + pulse);
      beacon(right, style.b, 4.8 + (1 - pulse));
    }

    // Completion/celebration bloom
    if (this.flash > 0.01) {
      const bloom = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.7);
      bloom.addColorStop(0, rgba(mix(style.a, style.b, 0.5), 0.16 * this.flash));
      bloom.addColorStop(1, rgba(style.a, 0));
      ctx.fillStyle = bloom;
      ctx.fillRect(0, 0, W, H);
    }

    // Vignette so foreground glass panels remain readable
    ctx.globalCompositeOperation = 'source-over';
    const vg = ctx.createLinearGradient(0, 0, 0, H);
    vg.addColorStop(0, 'rgba(3,5,11,0.32)');
    vg.addColorStop(0.45, 'rgba(3,5,11,0.04)');
    vg.addColorStop(1, 'rgba(3,5,11,0.55)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, W, H);
  }
}
