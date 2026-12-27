// Bounded frequency-band mapping shared by the sandboxed analyzer and the
// parent-owned music visualizer. Only normalized numeric levels leave the
// runner; raw audio samples never cross the MessagePort.

export const SPECTRUM_BANDS = 18;
export const SPECTRUM_FFT_SIZE = 2048;
export const SPECTRUM_SMOOTHING = 0.78;
export const SPECTRUM_INTERVAL_MS = 33;

const MIN_HZ = 40;
const MAX_HZ = 16000;
const NOISE_FLOOR = 0.08;
const ATTACK_MS = 35;
const RELEASE_MS = 220;

function clampLevel(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Log-spaced FFT bin ranges ordered from low to high frequencies. */
export function spectrumRanges(sampleRate, fftSize = SPECTRUM_FFT_SIZE, count = SPECTRUM_BANDS) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 ||
      !Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0 ||
      !Number.isInteger(count) || count < 1 || count > 128) {
    return [];
  }
  const binCount = fftSize / 2;
  const binHz = sampleRate / fftSize;
  const maxHz = Math.min(MAX_HZ, sampleRate / 2);
  const minHz = Math.min(MIN_HZ, maxHz * 0.5);
  if (!(maxHz > minHz) || !(binHz > 0)) return [];
  const ratio = maxHz / minHz;
  const ranges = [];
  for (let i = 0; i < count; i += 1) {
    const lowHz = minHz * ratio ** (i / count);
    const highHz = minHz * ratio ** ((i + 1) / count);
    const start = Math.max(1, Math.min(binCount - 1, Math.floor(lowHz / binHz)));
    const end = Math.min(binCount, Math.max(start + 1, Math.ceil(highHz / binHz)));
    ranges.push({ start, end });
  }
  return ranges;
}

/** Convert byte FFT magnitudes into bounded per-band visual levels. */
export function spectrumLevels(frequencyBytes, ranges) {
  if (!Array.isArray(ranges)) return [];
  const levels = new Array(ranges.length).fill(0);
  if (!frequencyBytes || typeof frequencyBytes.length !== 'number') return levels;
  const available = frequencyBytes.length;
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end)) continue;
    let sum = 0;
    let peak = 0;
    let count = 0;
    const start = Math.max(0, range.start);
    const end = Math.min(available, range.end);
    for (let bin = start; bin < end; bin += 1) {
      const raw = Number(frequencyBytes[bin]);
      if (!Number.isFinite(raw)) continue;
      const value = Math.max(0, Math.min(255, raw)) / 255;
      sum += value;
      if (value > peak) peak = value;
      count += 1;
    }
    if (!count) continue;
    const combined = (sum / count) * 0.65 + peak * 0.35;
    const gated = Math.max(0, Math.min(1, (combined - NOISE_FLOOR) / (1 - NOISE_FLOOR)));
    levels[i] = Math.pow(gated, 0.82);
  }
  return levels;
}

/** Validate untrusted runner input against the expected band count. */
export function normalizeSpectrumLevels(input, count = SPECTRUM_BANDS) {
  const levels = new Array(count).fill(0);
  if (!Array.isArray(input)) return levels;
  for (let i = 0; i < count; i += 1) levels[i] = clampLevel(Number(input[i]));
  return levels;
}

/** Fast attack and slower release for smooth, responsive bar motion. */
export function smoothSpectrumLevels(previous, target, elapsedMs, count = SPECTRUM_BANDS) {
  const dt = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const levels = new Array(count).fill(0);
  for (let i = 0; i < count; i += 1) {
    const current = clampLevel(Number(previous?.[i]));
    const next = clampLevel(Number(target?.[i]));
    const tau = next > current ? ATTACK_MS : RELEASE_MS;
    const factor = dt > 0 ? 1 - Math.exp(-dt / tau) : 0;
    const value = current + (next - current) * factor;
    levels[i] = next === 0 && value < 0.001 ? 0 : value;
  }
  return levels;
}
