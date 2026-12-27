// AIFF/AIFC FORM chunk sanitizer. Sound data and synthesis/loop structures are
// copied verbatim; text, comment, ID3 and XMP metadata chunks are dropped.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import { concatBytes, fail, fourcc, u16be, u32be, writeU32be } from './util.js';

const SAFE_IDS = new Set(['COMM', 'SSND', 'FVER', 'MARK', 'INST']);

function malformed(code = 'aiff_malformed') { fail(code); }

function parseChunks(bytes) {
  if (bytes.length < 12) malformed();
  if (fourcc(bytes, 0, 'aiff_malformed') !== 'FORM') malformed('aiff_form');
  const size = u32be(bytes, 4, 'aiff_malformed');
  if (size + 8 !== bytes.length) malformed('aiff_size');
  const form = fourcc(bytes, 8, 'aiff_malformed');
  if (form !== 'AIFF' && form !== 'AIFC') malformed('aiff_type');
  const chunks = [];
  let pos = 12;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) malformed();
    const id = fourcc(bytes, pos, 'aiff_malformed');
    const len = u32be(bytes, pos + 4, 'aiff_malformed');
    const start = pos + 8;
    if (start + len > bytes.length) malformed();
    const pad = len & 1;
    const end = start + len + pad;
    if (end > bytes.length) malformed();
    chunks.push({ id, data: bytes.subarray(start, start + len), raw: bytes.subarray(pos, end) });
    pos = end;
  }
  return { form, chunks };
}

function makeChunk(id, data) {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i) & 0xff;
  writeU32be(out, 4, data.length);
  out.set(data, 8);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processAiff(bytes, strip) {
  const stripping = Boolean(strip);
  const { form, chunks } = parseChunks(bytes);
  const report = newReport();
  const keep = [];
  let changed = false;
  for (const chunk of chunks) {
    const { id, data, raw } = chunk;
    if (SAFE_IDS.has(id)) {
      keep.push(raw);
      continue;
    }
    if (id === 'NAME' || id === 'AUTH' || id === 'ANNO' || id === '(c) ' || id === 'COMT') {
      if (data.some((b) => b !== 0 && b !== 0x20)) {
        const key = id === 'NAME' ? 'title' : id === 'AUTH' ? 'author' : id === '(c) ' ? 'copyright' : 'comment';
        reportTag(report, key, stripping);
      }
      addEntry(report, id === '(c) ' ? 'tag.aiff.copyright' : `tag.aiff.${id.trim()}`, 'embedded', stripping);
      if (!stripping) keep.push(raw);
      else changed = true;
      continue;
    }
    if (id === 'ID3 ' || id === 'id3 ') {
      addEntry(report, 'tag.id3v2', 'embedded', stripping);
      if (!stripping) keep.push(raw);
      else changed = true;
      continue;
    }
    if (/^(XMP |XML )$/i.test(id)) {
      addEntry(report, 'xmp', 'embedded', stripping);
      if (!stripping) keep.push(raw);
      else changed = true;
      continue;
    }
    addEntry(report, 'tag.aiff.unknown', 'embedded', stripping);
    if (!stripping) keep.push(raw);
    else changed = true;
  }
  if (!stripping || !changed) return { output: bytes, report, changed: false };
  const body = concatBytes(keep);
  const output = new Uint8Array(12 + body.length);
  output.set([0x46, 0x4f, 0x52, 0x4d], 0);
  writeU32be(output, 4, 4 + body.length);
  for (let i = 0; i < 4; i++) output[8 + i] = form.charCodeAt(i) & 0xff;
  output.set(body, 12);
  return { output, report, changed: true };
}
