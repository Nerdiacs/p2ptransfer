// GIF87a/GIF89a metadata sanitizer. Image descriptors, LZW streams, palettes
// and graphic control extensions are copied byte-for-byte. Comment, XMP,
// plain-text and unknown extension blocks are dropped when stripping.
import { addEntry, newReport } from './report.js';
import { concatBytes, fail, slice, startsWithAscii, u16le } from './util.js';

const SIG87 = 'GIF87a';
const SIG89 = 'GIF89a';

function malformed(code = 'gif_malformed') {
  fail(code);
}

function parseSubBlocks(bytes, pos) {
  const chunks = [];
  let start = pos;
  let cur = pos;
  while (true) {
    if (cur >= bytes.length) malformed();
    const len = bytes[cur];
    cur += 1;
    if (len === 0) break;
    if (cur + len > bytes.length) malformed();
    chunks.push(bytes.subarray(cur, cur + len));
    cur += len;
  }
  return { chunks, raw: bytes.subarray(start, cur), end: cur };
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processGif(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 13) malformed();
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  if (sig !== SIG87 && sig !== SIG89) malformed();
  let pos = 6;
  const lsd = bytes.subarray(pos, pos + 7);
  const packed = lsd[4];
  pos += 7;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (pos + gctSize > bytes.length) malformed();
    pos += gctSize;
  }
  const prefixEnd = pos;
  const report = newReport();
  const keep = [];
  let sawTrailer = false;

  while (pos < bytes.length) {
    const blockStart = pos;
    const intro = bytes[pos++];
    if (intro === 0x3b) {
      if (pos !== bytes.length) malformed();
      keep.push(bytes.subarray(blockStart, pos));
      sawTrailer = true;
      break;
    }
    if (intro === 0x2c) {
      // Image descriptor: 9 bytes after separator.
      if (pos + 9 > bytes.length) malformed();
      const descPacked = bytes[pos + 8];
      pos += 9;
      if (descPacked & 0x80) {
        const lctSize = 3 * (1 << ((descPacked & 0x07) + 1));
        if (pos + lctSize > bytes.length) malformed();
        pos += lctSize;
      }
      if (pos >= bytes.length) malformed();
      const minCode = bytes[pos++];
      if (minCode < 2 || minCode > 11) malformed();
      const blocks = parseSubBlocks(bytes, pos);
      pos = blocks.end;
      keep.push(bytes.subarray(blockStart, pos));
      continue;
    }
    if (intro === 0x21) {
      if (pos >= bytes.length) malformed();
      const label = bytes[pos++];
      const blocks = parseSubBlocks(bytes, pos);
      pos = blocks.end;
      const raw = bytes.subarray(blockStart, pos);
      if (label === 0xf9 || label === 0x00) {
        // Graphic control and reserved extension: structural rendering data.
        keep.push(raw);
        continue;
      }
      if (label === 0xfe) {
        const count = blocks.chunks.reduce((n, c) => n + c.length, 0);
        addEntry(report, 'gif.comment', 'embedded', stripping, Math.max(1, count));
        if (!stripping) keep.push(raw);
        else { /* dropped */ }
        continue;
      }
      if (label === 0xff) {
        const first = blocks.chunks[0] || new Uint8Array(0);
        const appId = first.length >= 11 ? String.fromCharCode(...first.subarray(0, 11)) : '';
        if (appId === 'NETSCAPE2.0' || appId === 'ANIMEXTS1.0') {
          keep.push(raw);
          continue;
        }
        if (appId === 'ICCRGBG1012') {
          // Display color profile; retained for correct rendering.
          keep.push(raw);
          continue;
        }
        const isXmp = appId === 'XMP DataXMP' || startsWithAscii(first, 'XMP DataXMP');
        addEntry(report, isXmp ? 'xmp' : 'gif.extension', 'embedded', stripping);
        if (!stripping) keep.push(raw);
        continue;
      }
      if (label === 0x01) {
        addEntry(report, 'gif.plaintext', 'embedded', stripping);
        if (!stripping) keep.push(raw);
        continue;
      }
      addEntry(report, 'gif.extension', 'embedded', stripping);
      if (!stripping) keep.push(raw);
      continue;
    }
    malformed('gif_structure');
  }
  if (!sawTrailer) malformed();
  if (!stripping) return { output: bytes, report, changed: false };
  const output = concatBytes([bytes.subarray(0, prefixEnd), ...keep]);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
