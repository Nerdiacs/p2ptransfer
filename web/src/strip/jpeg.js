// Losslessly strips selected JPEG metadata segments without touching entropy data.
import { addEntry, emptyStripMap, mergeReport, newReport } from './report.js';
import { processTiff } from './exif.js';

const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const XMP_PREFIX = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXT_PREFIX = 'http://ns.adobe.com/xmp/extension/\0';
const ICC_PREFIX = 'ICC_PROFILE\0';
const PS_PREFIX = 'Photoshop 3.0\0';

function malformed() {
  throw new Error('jpeg_malformed');
}

function startsWith(bytes, prefix, offset = 0) {
  if (offset < 0 || offset + prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[offset + i] !== prefix[i]) return false;
  return true;
}

function startsWithAscii(bytes, text) {
  if (text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[i] !== text.charCodeAt(i)) return false;
  return true;
}

function segment(marker, payload) {
  if (payload.length + 2 > 0xffff) malformed();
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (payload.length + 2) >>> 8;
  out[3] = (payload.length + 2) & 0xff;
  out.set(payload, 4);
  return out;
}

function parseSegments(bytes) {
  const len = bytes.length;
  if (len < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) malformed();
  const parts = [];
  let pos = 2;
  let sawEoi = false;
  while (pos < len) {
    if (bytes[pos] !== 0xff) malformed();
    const markerStart = pos;
    while (pos < len && bytes[pos] === 0xff) pos += 1;
    if (pos >= len) malformed();
    const marker = bytes[pos++];
    if (marker === 0x00 || marker === 0xd8) malformed();
    if (marker === 0xd9) {
      parts.push({ type: 'struct', raw: bytes.subarray(markerStart, pos) });
      sawEoi = true;
      if (pos !== len) malformed();
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push({ type: 'struct', raw: bytes.subarray(markerStart, pos) });
      continue;
    }
    if (pos + 2 > len) malformed();
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > len) malformed();
    const segEnd = pos + segLen;
    const payload = bytes.subarray(pos + 2, segEnd);
    if (marker === 0xda) {
      // Entropy-coded data runs until the next non-stuffed, non-restart marker.
      let e = segEnd;
      while (e < len) {
        if (bytes[e] !== 0xff) { e += 1; continue; }
        let q = e + 1;
        while (q < len && bytes[q] === 0xff) q += 1;
        if (q >= len) malformed();
        const code = bytes[q];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) { e = q + 1; continue; }
        break;
      }
      parts.push({ type: 'struct', raw: bytes.subarray(markerStart, e) });
      pos = e;
      continue;
    }
    parts.push({ type: 'segment', marker, raw: bytes.subarray(markerStart, segEnd), payload });
    pos = segEnd;
  }
  if (!sawEoi) malformed();
  return parts;
}

function appendReport(dst, src) {
  mergeReport(dst, src);
}

/**
 * @param {Uint8Array} bytes
 * @param {object|null} strip null = Keep all; otherwise category strip booleans
 */
export function processJpeg(bytes, strip) {
  const parts = parseSegments(bytes);
  const report = newReport();
  const out = [];
  const stripping = strip !== null;
  let changed = false;

  const drop = (id, category, count = 1, governed = false) => {
    if (!stripping) {
      addEntry(report, id, category, false, count);
      return false;
    }
    let remove;
    if (governed) remove = Boolean(strip[category]);
    else remove = id === 'jpeg.thumbnail' ? Boolean(strip.embedded) : true;
    addEntry(report, id, category, remove, count);
    if (remove) changed = true;
    return remove;
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type === 'struct') { out.push(part.raw); continue; }
    const { marker, payload } = part;
    if (marker === 0xfe) {
      if (!drop('jpeg.comment', 'embedded')) out.push(part.raw);
      continue;
    }
    if (marker === 0xe0) {
      if (startsWithAscii(payload, 'JFIF\0')) { out.push(part.raw); continue; }
      if (startsWithAscii(payload, 'JFXX\0')) {
        if (!drop('jpeg.thumbnail', 'embedded')) out.push(part.raw);
        continue;
      }
      if (!drop('jpeg.other-app', 'embedded')) out.push(part.raw);
      continue;
    }
    if (marker === 0xe1) {
      if (startsWith(payload, EXIF_PREFIX)) {
        const tiffBytes = payload.subarray(EXIF_PREFIX.length);
        const exifStrip = stripping ? strip : null;
        const result = processTiff(tiffBytes, exifStrip);
        appendReport(report, result.report);
        if (!stripping) {
          out.push(part.raw);
        } else {
          const newPayload = new Uint8Array(EXIF_PREFIX.length + result.output.length);
          newPayload.set(EXIF_PREFIX, 0);
          newPayload.set(result.output, EXIF_PREFIX.length);
          out.push(segment(0xe1, newPayload));
          changed = true;
        }
        continue;
      }
      const isXmp = startsWithAscii(payload, XMP_PREFIX) || startsWithAscii(payload, XMP_EXT_PREFIX);
      if (isXmp) {
        // XMP is a mixed container and cannot be safely split per category.
        if (!drop('xmp', 'embedded')) out.push(part.raw);
        continue;
      }
      if (!drop('jpeg.other-app', 'embedded')) out.push(part.raw);
      continue;
    }
    if (marker === 0xe2 && startsWithAscii(payload, ICC_PREFIX)) {
      out.push(part.raw); // ICC color profile is display data
      continue;
    }
    if (marker === 0xee && startsWithAscii(payload, 'Adobe')) {
      out.push(part.raw); // color transform marker required for correct decoding
      continue;
    }
    if (marker === 0xed && startsWithAscii(payload, PS_PREFIX)) {
      if (!drop('jpeg-iptc', 'embedded')) out.push(part.raw);
      continue;
    }
    if (marker >= 0xe0 && marker <= 0xef) {
      if (!drop('jpeg.other-app', 'embedded')) out.push(part.raw);
      continue;
    }
    out.push(part.raw);
  }

  if (!stripping) {
    return { output: bytes, report, changed: false };
  }

  let total = 2;
  for (const piece of out) total += piece.length;
  const output = new Uint8Array(total);
  output[0] = 0xff;
  output[1] = 0xd8;
  let offset = 2;
  for (const piece of out) { output.set(piece, offset); offset += piece.length; }
  return { output, report, changed };
}

export function jpegEmptyStripForTests() {
  return emptyStripMap();
}
