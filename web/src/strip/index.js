import { processJpeg } from './jpeg.js';
import { processPng } from './png.js';
import { processWebp } from './webp.js';
import { emptyStripMap } from './report.js';

export const MAX_INSPECT_BYTES = 256 * 1024 * 1024;

export function detectFormat(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return 'png';
  if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'webp';
  return 'unknown';
}

export function extensionMatches(format, filename) {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  if (format === 'jpeg') return ext === 'jpg' || ext === 'jpeg' || ext === 'jpe' || ext === 'jfif';
  if (format === 'png') return ext === 'png';
  if (format === 'webp') return ext === 'webp';
  return false;
}

/** @param {Uint8Array} bytes @param {'jpeg'|'png'|'webp'} format @param {object|null} strip */
export function processFormat(bytes, format, strip) {
  if (format === 'jpeg') return processJpeg(bytes, strip);
  if (format === 'png') return processPng(bytes, strip);
  if (format === 'webp') return processWebp(bytes, strip);
  throw new Error('unknown_format');
}

export { emptyStripMap };
