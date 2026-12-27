// WebP RIFF parser/rebuilder. Image bitstreams are copied verbatim; EXIF is
// rewritten with the shared allowlist and mixed/unknown metadata is dropped.
import { addEntry, mergeReport, newReport } from './report.js';
import { processTiff } from './exif.js';

const SAFE = new Set(['VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];

function malformed(code = 'webp_malformed') {
  throw new Error(code);
}

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function writeU32le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function fourcc(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function startsWith(bytes, prefix) {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

function parseChunks(bytes) {
  if (bytes.length < 12 || fourcc(bytes, 0) !== 'RIFF' || fourcc(bytes, 8) !== 'WEBP') malformed();
  if (u32le(bytes, 4) + 8 !== bytes.length) malformed();
  const chunks = [];
  let pos = 12;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) malformed();
    const id = fourcc(bytes, pos);
    for (let i = 0; i < 4; i++) {
      const ch = id.charCodeAt(i);
      if (ch < 0x20 || ch > 0x7e) malformed();
    }
    const size = u32le(bytes, pos + 4);
    const start = pos + 8;
    const end = start + size;
    const padded = end + (size & 1);
    if (padded > bytes.length) malformed();
    if (size & 1 && bytes[end] !== 0) malformed();
    chunks.push({ id, data: bytes.subarray(start, end) });
    pos = padded;
  }
  return chunks;
}

function makeChunk(id, data) {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  writeU32le(out, 4, data.length);
  out.set(data, 8);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip true = strip all descriptive metadata, false = keep original
 */
export function processWebp(bytes, strip) {
  const chunks = parseChunks(bytes);
  const report = newReport();
  const stripping = Boolean(strip);
  const vp8xCount = chunks.filter((c) => c.id === 'VP8X').length;
  if (vp8xCount > 1 || (vp8xCount === 1 && chunks[0].id !== 'VP8X')) malformed('webp_vp8x');
  if (vp8xCount === 1 && chunks[0].data.length !== 10) malformed('webp_vp8x');
  let hasMetadata = false;
  const outChunks = [];
  let hasExif = false;
  let sawImage = false;

  for (const chunk of chunks) {
    const { id, data } = chunk;
    if (id === 'VP8X') {
      const copy = data.slice();
      outChunks.push({ id, data: copy, vp8x: true });
      continue;
    }
    if (SAFE.has(id)) {
      if (id === 'VP8 ' || id === 'VP8L') sawImage = true;
      outChunks.push({ id, data });
      continue;
    }
    if (id === 'EXIF') {
      hasMetadata = true;
      hasExif = true;
      const hasPrefix = startsWith(data, EXIF_PREFIX);
      const tiff = data.subarray(hasPrefix ? EXIF_PREFIX.length : 0);
      const result = processTiff(tiff, stripping);
      mergeReport(report, result.report);
      let outData = data;
      if (stripping) {
        outData = new Uint8Array((hasPrefix ? EXIF_PREFIX.length : 0) + result.output.length);
        if (hasPrefix) outData.set(EXIF_PREFIX, 0);
        outData.set(result.output, hasPrefix ? EXIF_PREFIX.length : 0);
      }
      outChunks.push({ id, data: outData });
      continue;
    }
    if (id === 'XMP ') {
      hasMetadata = true;
      addEntry(report, 'xmp', 'embedded', stripping);
      if (!stripping) outChunks.push({ id, data });
      continue;
    }
    // Private/unknown chunks: preserve only in explicit Keep-all mode.
    addEntry(report, 'webp.unknown', 'embedded', stripping, 1);
    if (!stripping) outChunks.push({ id, data });
  }

  if (!sawImage && !outChunks.some((c) => c.id === 'ANIM' || c.id === 'ANMF')) malformed();
  if (stripping && hasMetadata && vp8xCount !== 1) malformed('webp_metadata_without_vp8x');
  if (!stripping) return { output: bytes, report, changed: false };

  for (const chunk of outChunks) {
    if (!chunk.vp8x) continue;
    // Clear XMP (always dropped above) and sync EXIF with what is actually present.
    let flags = chunk.data[0] & 0xff;
    flags &= ~0x04;
    if (hasExif) flags |= 0x08;
    else flags &= ~0x08;
    chunk.data[0] = flags;
  }

  const encoded = outChunks.map((c) => makeChunk(c.id, c.data));
  let total = 12;
  for (const c of encoded) total += c.length;
  const output = new Uint8Array(total);
  output.set([0x52, 0x49, 0x46, 0x46], 0);
  writeU32le(output, 4, total - 8);
  output.set([0x57, 0x45, 0x42, 0x50], 8);
  let offset = 12;
  for (const c of encoded) { output.set(c, offset); offset += c.length; }
  const differs = output.length !== bytes.length || output.some((v, i) => v !== bytes[i]);
  return { output: differs ? output : bytes, report, changed: differs };
}
