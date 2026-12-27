// Decorative landing background parameters. A seed is chosen once per page
// load, then motion is a continuous function of time. No aggregate data, DOM,
// storage or I/O enters this module.
const TAU = Math.PI * 2;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function frac(v) {
  return v - Math.floor(v);
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomAmbientSeed() {
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

/**
 * @param {number} [seed]
 * @param {number} [colorCount] number of renderer palette slots to address
 */
export function buildAmbientScene(seed = randomAmbientSeed(), colorCount = 4) {
  const normalizedSeed = Number.isFinite(seed) ? Math.trunc(seed) >>> 0 : 0;
  const paletteSize = Number.isFinite(colorCount) ? clamp(Math.floor(colorCount), 1, 16) : 4;
  const random = seededRandom(normalizedSeed);
  const range = (lo, hi) => lo + (hi - lo) * random();
  const pick = (count) => Math.min(count - 1, Math.floor(random() * count));
  const signed = (lo, hi) => range(lo, hi) * (random() < 0.5 ? -1 : 1);

  const laneCount = 6 + pick(4);
  const lanes = Array.from({ length: laneCount }, (_, i) => ({
    y: 0.09 + ((i + range(0.2, 0.8)) / laneCount) * 0.82,
    amplitude: range(0.022, 0.058),
    waves: range(0.55, 1.15),
    overtone: range(1.55, 2.2),
    overtoneAmplitude: range(0.2, 0.42),
    overtoneSpeed: range(0.32, 0.68),
    phase: range(0, TAU),
    overtonePhase: range(0, TAU),
    speed: signed(0.07, 0.19),
    width: range(0.7, 1.45),
    alpha: range(0.075, 0.135),
    color: pick(paletteSize),
    highlight: random() < 0.35,
  }));

  const ribbonCount = 2 + pick(2);
  const ribbons = Array.from({ length: ribbonCount }, () => ({
    y: range(0.2, 0.8),
    height: range(0.1, 0.26),
    angle: range(-0.44, -0.24),
    drift: range(0.025, 0.055),
    phase: range(0, TAU),
    speed: signed(0.06, 0.13),
    alpha: range(0.018, 0.034),
    color: pick(paletteSize),
  }));

  const pointCount = 5 + pick(5);
  const points = Array.from({ length: pointCount }, () => ({
    lane: pick(lanes.length),
    phase: random(),
    speed: signed(0.006, 0.014),
    size: range(0.75, 1.55),
    alpha: range(0.18, 0.42),
    color: pick(paletteSize),
  }));

  return {
    speed: range(0.72, 1.08),
    washA: pick(paletteSize),
    washB: pick(paletteSize),
    washAlphaA: range(0.04, 0.06),
    washAlphaB: range(0.024, 0.038),
    gridAlpha: range(0.028, 0.04),
    lanes,
    ribbons,
    points,
  };
}

// Normalised vertical offset for one lane sample. Used by the renderer and
// covered by continuity tests so motion stays smooth at every frame size.
export function sampleAmbientLane(lane, u, time) {
  const first = Math.sin(u * TAU * lane.waves + lane.phase + time * lane.speed);
  const second = Math.sin(
    u * TAU * lane.waves * lane.overtone
    + lane.overtonePhase
    - time * lane.speed * lane.overtoneSpeed,
  );
  return lane.amplitude * (first + second * lane.overtoneAmplitude);
}

export function sampleAmbientPoint(point, time) {
  return frac(point.phase + time * point.speed);
}

export function ambientPointFade(u) {
  const fade = Math.sin(clamp(u, 0, 1) * Math.PI);
  return fade * fade;
}

export function ambientRibbonOffset(ribbon, time) {
  return Math.sin(ribbon.phase + time * ribbon.speed) * ribbon.drift;
}
