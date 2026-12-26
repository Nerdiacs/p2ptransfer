import { randomBytes } from './encoding.js';
import { MAX_DATA_CHUNK } from './frames.js';

export const PADDING_CAP_BYTES = 128 * 1024 * 1024; // per-file extra ceiling
export const PADDING_MODES = Object.freeze(['balanced', 'strong', 'off']);

export function decoyCount(mode, remainingBytes, randomUnit) {
  if (!PADDING_MODES.includes(mode)) throw new Error('invalid padding mode');
  if (typeof remainingBytes !== 'number' || !Number.isSafeInteger(remainingBytes) || remainingBytes < 0) throw new Error('invalid size');
  if (typeof randomUnit !== 'number' || !Number.isFinite(randomUnit) || randomUnit < 0 || randomUnit >= 1) throw new Error('invalid random');
  if (mode === 'off') return 0;
  const rate = mode === 'balanced' ? 0.1 : remainingBytes <= 64 * 1024 * 1024 ? 0.25 : 0.15;
  const extraMax = Math.floor(Math.min(remainingBytes * rate, PADDING_CAP_BYTES));
  const extra = Math.floor(randomUnit * (extraMax + 1));
  return Math.max(1, Math.ceil(extra / MAX_DATA_CHUNK));
}

// Upper bound a receiver uses to reject absurd decoy streams. The host is
// authenticated, but a bug or malicious peer must not cause unbounded traffic.
export function maxDecoysForBytes(remainingBytes) {
  const extraMax = Math.floor(Math.min(remainingBytes * 0.25, PADDING_CAP_BYTES));
  return Math.max(1, Math.ceil(extraMax / MAX_DATA_CHUNK)) + 4;
}

export function randomUnit() {
  const v = new Uint32Array(1);
  crypto.getRandomValues(v);
  return v[0] / 0x100000000;
}

// Padding is encrypted by AES-GCM, so a large CSPRNG pool is enough. It avoids
// one getRandomValues call for every 16 KiB record without weakening secrecy.
export class PadPool {
  constructor(size = 256 * 1024) {
    this.buffer = new Uint8Array(size);
    this.offset = size;
  }

  take(length) {
    if (length === 0) return new Uint8Array(0);
    if (length > this.buffer.length) return randomBytes(length);
    if (this.offset + length > this.buffer.length) {
      // getRandomValues accepts at most 65,536 bytes per call; randomBytes chunks it.
      this.buffer = randomBytes(this.buffer.length);
      this.offset = 0;
    }
    const out = this.buffer.slice(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
}
