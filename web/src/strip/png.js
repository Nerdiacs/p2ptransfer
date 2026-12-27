// PNG chunk parser/rebuilder. Critical and display chunks are copied verbatim;
// metadata chunks are classified, dropped or (for eXIf) rewritten via the EXIF allowlist.
import { addEntry, mergeReport, newReport } from './report.js';
import { processTiff } from './exif.js';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_CHUNK = 64 * 1024 * 1024;
const TEXT_TYPES = new Set(['tEXt', 'zTXt', 'iTXt']);
const SAFE_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'iCCP', 'sRGB', 'gAMA', 'cHRM', 'cICP', 'mDCv', 'cLLi', 'sBIT',
  'bKGD', 'hIST', 'tRNS', 'pHYs', 'acTL', 'fcTL', 'fdAT', 'sPLT', 'sTER', 'oFFs', 'sCAL', 'pCAL',
]);
const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];

function malformed(code = 'png_malformed') {
  throw new Error(code);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes, data) {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function writeU32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function ascii(bytes) {
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}

function makeChunk(type, data) {
  const typeBytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) typeBytes[i] = type.charCodeAt(i);
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  writeU32(out, 8 + data.length, crc32(typeBytes, data));
  return out;
}

function parseChunks(bytes) {
  if (bytes.length < 8 + 12) malformed();
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) malformed();
  const chunks = [];
  let pos = 8;
  let sawEnd = false;
  while (pos < bytes.length) {
    if (sawEnd || pos + 12 > bytes.length) malformed();
    const length = u32be(bytes, pos);
    if (length > MAX_CHUNK || pos + 12 + length > bytes.length) malformed();
    const typeBytes = bytes.subarray(pos + 4, pos + 8);
    for (const b of typeBytes) {
      if (!((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) malformed();
    }
    const type = ascii(typeBytes);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    const storedCrc = u32be(bytes, pos + 8 + length);
    if (crc32(typeBytes, data) !== storedCrc) malformed('png_crc');
    chunks.push({ type, data, raw: bytes.subarray(pos, pos + 12 + length) });
    pos += 12 + length;
    if (type === 'IEND') sawEnd = true;
  }
  if (!sawEnd || chunks[0].type !== 'IHDR' || chunks[chunks.length - 1].type !== 'IEND') malformed();
  if (chunks.filter((c) => c.type === 'IHDR').length !== 1 || !chunks.some((c) => c.type === 'IDAT')) malformed();
  const iend = chunks[chunks.length - 1];
  if (iend.data.length !== 0) malformed();
  return chunks;
}

function classifyKeyword(keyword) {
  const lower = keyword.toLowerCase();
  if (lower === 'xml:com.adobe.xmp') return 'xmp';
  if (/gps|location|latitude|longitude/.test(lower)) return 'location';
  if (/time|date/.test(lower)) return 'dates';
  if (/^(author|artist|copyright|creator|owner|byline|credit|contact|e-?mail)/.test(lower)) return 'author';
  if (/software|generator|processing|application/.test(lower)) return 'software';
  return 'embedded';
}

function textKeyword(data) {
  const nul = data.indexOf(0);
  if (nul < 1 || nul > 80) malformed('png_text_keyword');
  let keyword = '';
  for (let i = 0; i < nul; i++) {
    const b = data[i];
    if (b < 0x20 || b > 0x7e) malformed('png_text_keyword');
    keyword += String.fromCharCode(b);
  }
  return keyword;
}

function startsWith(bytes, prefix) {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip true = strip all descriptive metadata, false = keep original
 */
export function processPng(bytes, strip) {
  const chunks = parseChunks(bytes);
  const report = newReport();
  const stripping = Boolean(strip);
  const out = [];
  let changed = false;

  for (const chunk of chunks) {
    const { type, data } = chunk;
    if (SAFE_CHUNKS.has(type)) {
      out.push(chunk.raw);
      continue;
    }
    if (TEXT_TYPES.has(type)) {
      const keyword = textKeyword(data);
      const cls = classifyKeyword(keyword);
      if (cls === 'xmp') {
        addEntry(report, 'xmp', 'embedded', stripping);
        if (!stripping) out.push(chunk.raw);
        else changed = true;
      } else {
        const remove = stripping;
        addEntry(report, `png.text.${cls}`, cls, remove);
        if (!remove) out.push(chunk.raw);
        else changed = true;
      }
      continue;
    }
    if (type === 'eXIf') {
      const hasPrefix = startsWith(data, EXIF_PREFIX);
      const tiff = data.subarray(hasPrefix ? EXIF_PREFIX.length : 0);
      const result = processTiff(tiff, stripping);
      mergeReport(report, result.report);
      if (!stripping) {
        out.push(chunk.raw);
      } else {
        const outData = new Uint8Array((hasPrefix ? EXIF_PREFIX.length : 0) + result.output.length);
        if (hasPrefix) outData.set(EXIF_PREFIX, 0);
        outData.set(result.output, hasPrefix ? EXIF_PREFIX.length : 0);
        out.push(makeChunk('eXIf', outData));
        changed = true;
      }
      continue;
    }
    if (type === 'tIME') {
      if (data.length !== 7) malformed('png_time');
      const remove = stripping;
      addEntry(report, 'png.time', 'dates', remove);
      if (!remove) out.push(chunk.raw);
      else changed = true;
      continue;
    }
    if (type === 'dSIG') {
      addEntry(report, 'png.signature', 'embedded', stripping);
      if (!stripping) out.push(chunk.raw);
      else changed = true;
      continue;
    }
    const critical = (type.charCodeAt(0) & 0x20) === 0;
    if (critical) {
      if (stripping) malformed('png_unknown_critical');
      out.push(chunk.raw);
      continue;
    }
    // Unknown ancillary chunks can carry arbitrary private metadata. Report
    // them for transparency and remove them whenever any stripping is active.
    addEntry(report, 'png.unknown', 'embedded', stripping);
    if (!stripping) out.push(chunk.raw);
    else changed = true;
  }

  if (!stripping) return { output: bytes, report, changed: false };
  let total = PNG_SIG.length;
  for (const piece of out) total += piece.length;
  const output = new Uint8Array(total);
  output.set(PNG_SIG, 0);
  let offset = PNG_SIG.length;
  for (const piece of out) { output.set(piece, offset); offset += piece.length; }
  const differs = output.length !== bytes.length || output.some((v, i) => v !== bytes[i]);
  return { output: differs ? output : bytes, report, changed: differs };
}
