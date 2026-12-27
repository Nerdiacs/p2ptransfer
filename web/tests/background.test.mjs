import test from 'node:test';
import assert from 'node:assert/strict';
import { FieldBackground } from '../src/bg/field.js';

function withBackgroundEnvironment({ reduced = false, app = false } = {}) {
  const saved = {};
  for (const key of [
    'window', 'document', 'matchMedia', 'IntersectionObserver',
    'requestAnimationFrame', 'cancelAnimationFrame',
  ]) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }

  const ops = { fill: 0, fillRect: 0, stroke: 0 };
  const win = new EventTarget();
  const doc = new EventTarget();
  win.innerWidth = 1440;
  win.innerHeight = 1000;
  doc.hidden = false;
  doc.documentElement = { clientWidth: 1440, clientHeight: 1000 };
  doc.body = { classList: { contains: (name) => app && name === 'page-app' } };
  doc.defaultView = win;

  const rect = { left: 0, top: 0, right: 1440, bottom: 1000, width: 1440, height: 1000 };
  const gradient = { addColorStop() {} };
  const ctx = {
    setTransform() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    fillRect() { ops.fillRect += 1; },
    stroke() { ops.stroke += 1; },
    fill() { ops.fill += 1; },
    createLinearGradient() { return gradient; },
  };
  const canvas = {
    width: 1,
    height: 1,
    isConnected: true,
    style: { display: 'block', visibility: 'visible', opacity: '1' },
    ownerDocument: doc,
    getContext() { return ctx; },
    getBoundingClientRect() { return rect; },
  };
  win.getComputedStyle = () => canvas.style;

  function query(matches) {
    const entry = new EventTarget();
    entry.matches = matches;
    return entry;
  }
  const reducedQuery = query(reduced);
  const coveredQuery = query(false);
  const matchMedia = (value) => (value.includes('prefers-reduced-motion') ? reducedQuery : coveredQuery);

  let ioCallback = null;
  let disconnected = false;
  class FakeIntersectionObserver {
    constructor(callback) { ioCallback = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  }

  let rafId = 0;
  const rafQueue = new Map();
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.matchMedia = matchMedia;
  globalThis.IntersectionObserver = FakeIntersectionObserver;
  globalThis.requestAnimationFrame = (fn) => {
    rafId += 1;
    rafQueue.set(rafId, fn);
    return rafId;
  };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };

  return {
    canvas,
    setIntersecting(value) {
      ioCallback([{ isIntersecting: value, intersectionRatio: value ? 1 : 0 }]);
    },
    setHidden(value) {
      doc.hidden = value;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    setReduced(value) {
      reducedQuery.matches = value;
      reducedQuery.dispatchEvent(new Event('change'));
    },
    setCovered(value) {
      coveredQuery.matches = value;
      coveredQuery.dispatchEvent(new Event('change'));
    },
    draws: () => ops.fill + ops.fillRect + ops.stroke,
    runRaf(now) {
      const queued = Array.from(rafQueue.values());
      rafQueue.clear();
      for (const fn of queued) fn(now);
    },
    rafCount: () => rafQueue.size,
    get disconnected() { return disconnected; },
    restore() {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

test('ambient canvas starts only when intersecting and pauses without drawing when hidden', () => {
  const env = withBackgroundEnvironment();
  const bg = new FieldBackground(env.canvas);
  try {
    bg.setAmbient(1234);
    assert.equal(env.canvas.width, 1, 'no canvas work before visibility is known');
    assert.equal(env.rafCount(), 0);
    assert.equal(env.draws(), 0);

    env.setIntersecting(true);
    assert.ok(env.canvas.width > 1);
    assert.equal(env.rafCount(), 1);
    env.runRaf(100);
    const first = env.draws();
    assert.ok(first > 0);
    env.runRaf(116);
    assert.equal(env.draws(), first, 'paint is capped below display refresh');
    env.runRaf(133);
    assert.ok(env.draws() > first);

    env.canvas.style.display = 'none';
    env.setIntersecting(false);
    assert.equal(env.rafCount(), 0);
    const frozen = env.draws();
    env.runRaf(166);
    env.runRaf(199);
    assert.equal(env.draws(), frozen);

    env.canvas.style.display = 'block';
    env.setIntersecting(true);
    assert.equal(env.rafCount(), 1);
    env.runRaf(300);
    env.runRaf(333);
    assert.ok(env.draws() > frozen);
  } finally {
    bg.dispose();
    env.restore();
  }
});

test('ambient canvas cancels animation in hidden tabs and resumes on return', () => {
  const env = withBackgroundEnvironment();
  const bg = new FieldBackground(env.canvas);
  try {
    bg.setAmbient(99);
    env.setIntersecting(true);
    env.runRaf(100);
    env.runRaf(133);
    const before = env.draws();
    assert.ok(before > 0);

    env.setHidden(true);
    assert.equal(env.rafCount(), 0);
    env.runRaf(166);
    env.runRaf(199);
    assert.equal(env.draws(), before);

    env.setHidden(false);
    assert.equal(env.rafCount(), 1);
    env.runRaf(300);
    env.runRaf(333);
    assert.ok(env.draws() > before);
  } finally {
    bg.dispose();
    env.restore();
  }
});

test('reduced motion paints one static frame and stops the animation loop', () => {
  const env = withBackgroundEnvironment({ reduced: true });
  const bg = new FieldBackground(env.canvas);
  try {
    bg.setAmbient(7);
    env.setIntersecting(true);
    assert.equal(env.rafCount(), 1, 'one redraw is requested for the static frame');
    env.runRaf(100);
    const first = env.draws();
    assert.ok(first > 0);
    assert.equal(env.rafCount(), 0);
    env.runRaf(133);
    env.runRaf(166);
    assert.equal(env.draws(), first);

    env.setReduced(false);
    assert.equal(env.rafCount(), 1);
    env.runRaf(300);
    env.runRaf(333);
    assert.ok(env.draws() > first);

    env.setReduced(true);
    assert.equal(env.rafCount(), 1, 'reduced motion settles to a static redraw');
    env.runRaf(366);
    const paused = env.draws();
    env.runRaf(399);
    assert.equal(env.draws(), paused);
    assert.equal(env.rafCount(), 0);
  } finally {
    bg.dispose();
    env.restore();
  }
});

test('dispose disconnects visibility observation and cancels scheduled work', () => {
  const env = withBackgroundEnvironment();
  const bg = new FieldBackground(env.canvas);
  try {
    bg.setAmbient(5);
    env.setIntersecting(true);
    assert.equal(env.rafCount(), 1);
    bg.dispose();
    assert.equal(env.rafCount(), 0);
    assert.equal(env.disconnected, true);
    env.runRaf(500);
    assert.equal(env.draws(), 0);
  } finally {
    bg.dispose();
    env.restore();
  }
});

test('an opaque app layout suppresses background animation and resumes when uncovered', () => {
  const env = withBackgroundEnvironment({ app: true });
  const bg = new FieldBackground(env.canvas);
  try {
    bg.setAmbient(31);
    env.setIntersecting(true);
    env.runRaf(100);
    env.runRaf(133);
    const before = env.draws();
    assert.ok(before > 0);

    env.setCovered(true);
    assert.equal(env.rafCount(), 0);
    env.runRaf(166);
    env.runRaf(199);
    assert.equal(env.draws(), before);

    env.setCovered(false);
    assert.equal(env.rafCount(), 1);
    env.runRaf(300);
    env.runRaf(333);
    assert.ok(env.draws() > before);
  } finally {
    bg.dispose();
    env.restore();
  }
});
