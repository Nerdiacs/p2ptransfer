// Content-based format detection and sanitizer dispatch. Extension names are
// only used to warn about mismatches; they never choose a sanitizer.
import { processJpeg } from './jpeg.js';
import { processPng } from './png.js';
import { processWebp } from './webp.js';
import { processGif } from './gif.js';
import { processTiffFile } from './tiff.js';
import { processHeif } from './heif.js';
import { processMp3 } from './mp3.js';
import { processWav } from './wav.js';
import { processAiff } from './aiff.js';
import { processFlac } from './flac.js';
import { processOgg } from './ogg.js';
import { processMp4 } from './mp4.js';
import { processMkv } from './mkv.js';
import { processAvi } from './avi.js';

export const MAX_INSPECT_BYTES = 256 * 1024 * 1024;

export const SUPPORTED_FORMATS = Object.freeze([
  'jpeg', 'png', 'webp', 'gif', 'tiff', 'heif', 'mp3', 'wav', 'aiff', 'flac', 'ogg', 'mp4', 'matroska', 'avi',
]);

function ascii4(b, o) {
  if (o + 4 > b.length) return '';
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

function ftypBrands(head) {
  if (head.length < 12 || ascii4(head, 4) !== 'ftyp') return null;
  const boxSize = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0;
  if (boxSize < 12) return null;
  const end = Math.min(head.length, boxSize);
  if (end < 12) return null;
  const brands = new Set();
  const major = ascii4(head, 8);
  if (major) brands.add(major);
  for (let off = 16; off + 4 <= end; off += 4) brands.add(ascii4(head, off));
  return brands;
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis', 'hevm', 'hevs', 'avif', 'avis']);
const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'mp71', 'M4A ', 'M4B ',
  'M4V ', 'M4P ', 'qt  ', 'avc1', 'dash', 'f4v ', '3gp4', '3gp5', '3gp6', '3g2a',
]);

function isMpegAudioFrame(head) {
  if (head.length < 4) return false;
  if (head[0] !== 0xff || (head[1] & 0xe0) !== 0xe0) return false;
  const version = (head[1] >> 3) & 0x03;
  const layer = (head[1] >> 1) & 0x03;
  const bitrate = (head[2] >> 4) & 0x0f;
  const rate = (head[2] >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrate !== 0x0f && rate !== 0x03;
}

/** @param {Uint8Array} head At least the first 64 bytes when available. */
export function detectFormat(head) {
  if (!(head instanceof Uint8Array) || head.length < 4) return 'unknown';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
      head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return 'png';
  if (head.length >= 12 && ascii4(head, 0) === 'RIFF' && ascii4(head, 8) === 'WEBP') return 'webp';
  if (head.length >= 6 && (ascii4(head, 0) === 'GIF8' || ascii4(head, 0) === 'GIF8') && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return 'gif';
  if (head.length >= 4 && ((head[0] === 0x49 && head[1] === 0x49 && (head[2] === 0x2a || head[2] === 0x2b) && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && (head[3] === 0x2a || head[3] === 0x2b)))) return 'tiff';
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'matroska';
  const brands = ftypBrands(head);
  if (brands) {
    for (const brand of brands) if (HEIF_BRANDS.has(brand)) return 'heif';
    for (const brand of brands) if (MP4_BRANDS.has(brand)) return 'mp4';
    // Other ISOBMFF files are treated as MP4-family containers; the parser
    // validates the structure and fails closed when it is not a supported layout.
    return 'mp4';
  }
  if (head.length >= 12 && ascii4(head, 0) === 'RIFF' && ascii4(head, 8) === 'WAVE') return 'wav';
  if (head.length >= 12 && ascii4(head, 0) === 'RF64' && ascii4(head, 8) === 'WAVE') return 'wav';
  if (head.length >= 12 && ascii4(head, 0) === 'RIFF' && ascii4(head, 8) === 'AVI ') return 'avi';
  if (head.length >= 12 && ascii4(head, 0) === 'FORM' && (ascii4(head, 8) === 'AIFF' || ascii4(head, 8) === 'AIFC')) return 'aiff';
  if (head.length >= 4 && ascii4(head, 0) === 'OggS') return 'ogg';
  if (head.length >= 4 && ascii4(head, 0) === 'fLaC') return 'flac';
  if (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'mp3';
  if (isMpegAudioFrame(head)) return 'mp3';
  return 'unknown';
}

const EXTENSIONS = new Map([
  ['jpeg', new Set(['jpg', 'jpeg', 'jpe', 'jfif'])],
  ['png', new Set(['png'])],
  ['webp', new Set(['webp'])],
  ['gif', new Set(['gif'])],
  ['tiff', new Set(['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw', 'pef', 'rw2', 'srw'])],
  ['heif', new Set(['heic', 'heif', 'hif', 'heics', 'avif', 'avis'])],
  ['mp3', new Set(['mp3', 'mp2', 'mpga'])],
  ['wav', new Set(['wav', 'wave', 'rf64'])],
  ['aiff', new Set(['aif', 'aiff', 'aifc'])],
  ['flac', new Set(['flac'])],
  ['ogg', new Set(['ogg', 'oga', 'ogv', 'ogx', 'opus', 'spx'])],
  ['mp4', new Set(['mp4', 'm4a', 'm4v', 'm4b', 'mov', '3gp', '3g2'])],
  ['matroska', new Set(['mkv', 'webm', 'mka', 'mks'])],
  ['avi', new Set(['avi'])],
]);

export function extensionMatches(format, filename) {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  const set = EXTENSIONS.get(format);
  return Boolean(set && set.has(ext));
}

export function isSupportedFormat(format) {
  return SUPPORTED_FORMATS.includes(format);
}

/** @param {Uint8Array} bytes @param {string} format @param {boolean} strip */
export function processFormat(bytes, format, strip) {
  switch (format) {
    case 'jpeg': return processJpeg(bytes, strip);
    case 'png': return processPng(bytes, strip);
    case 'webp': return processWebp(bytes, strip);
    case 'gif': return processGif(bytes, strip);
    case 'tiff': return processTiffFile(bytes, strip);
    case 'heif': return processHeif(bytes, strip);
    case 'mp3': return processMp3(bytes, strip);
    case 'wav': return processWav(bytes, strip);
    case 'aiff': return processAiff(bytes, strip);
    case 'flac': return processFlac(bytes, strip);
    case 'ogg': return processOgg(bytes, strip);
    case 'mp4': return processMp4(bytes, strip);
    case 'matroska': return processMkv(bytes, strip);
    case 'avi': return processAvi(bytes, strip);
    default: throw new Error('unknown_format');
  }
}
