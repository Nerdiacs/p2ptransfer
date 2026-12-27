// Matroska/WebM EBML metadata sanitizer. Removes Tags, Attachments, Chapters,
// Info title/app/date fields and track names; keeps clusters and codec data
// byte-for-byte. Seek/index elements are dropped because offsets change.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import { concatBytes, fail, decodeUtf8 } from './util.js';

function malformed(code = 'mkv_malformed') { fail(code); }

const ID_EBML = 0x1a45dfa3;
const ID_DOCTYPE = 0x4282;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACKENTRY = 0xae;
const ID_CLUSTER = 0x1f43b675;
const ID_TAGS = 0x1254c367;
const ID_ATTACHMENTS = 0x1941a469;
const ID_CHAPTERS = 0x1043a770;
const ID_SEEKHEAD = 0x114d9b74;
const ID_CUES = 0x1c53bb6b;
const ID_VOID = 0xec;
const ID_CRC32 = 0xbf;
const ID_TITLE = 0x7ba9;
const ID_DATEUTC = 0x4461;
const ID_MUXINGAPP = 0x4d80;
const ID_WRITINGAPP = 0x5741;
const ID_SEGMENT_FILENAME = 0x7384;
const ID_PREV_FILENAME = 0x3c83;
const ID_NEXT_FILENAME = 0x3c85;
const ID_NAME = 0x536e;
const ID_SIMPLETAG = 0x67c8;
const ID_TAGNAME = 0x45a3;
const ID_TAGSTRING = 0x4487;

function readId(bytes, pos, end) {
  if (pos >= end) malformed();
  const first = bytes[pos];
  if (first === 0) malformed();
  let len = 1;
  while (len <= 4 && (first & (0x80 >> (len - 1))) === 0) len += 1;
  if (len > 4 || pos + len > end) malformed();
  let value = 0;
  for (let i = 0; i < len; i++) value = value * 256 + bytes[pos + i];
  return { value, bytes: bytes.subarray(pos, pos + len), len };
}

function readSize(bytes, pos, end) {
  if (pos >= end) malformed();
  const first = bytes[pos];
  if (first === 0) malformed();
  let len = 1;
  while (len <= 8 && (first & (0x80 >> (len - 1))) === 0) len += 1;
  if (len > 8 || pos + len > end) malformed();
  const mask = 0xff >> len;
  let value = first & mask;
  let allOnes = value === mask;
  for (let i = 1; i < len; i++) {
    value = value * 256 + bytes[pos + i];
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: allOnes };
}

function readElement(bytes, pos, end) {
  const id = readId(bytes, pos, end);
  const size = readSize(bytes, pos + id.len, end);
  const dataStart = pos + id.len + size.len;
  if (size.unknown) return { id: id.value, idBytes: id.bytes, size: end - dataStart, dataStart, end, headerLen: id.len + size.len, unknown: true };
  if (size.value > end - dataStart) malformed('mkv_size');
  return { id: id.value, idBytes: id.bytes, size: size.value, dataStart, end: dataStart + size.value, headerLen: id.len + size.len, unknown: false };
}

function listElements(bytes, start, end, limit = 100000) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const el = readElement(bytes, pos, end);
    if (el.unknown) malformed('mkv_unknown_size');
    out.push(el);
    pos = el.end;
    if (out.length > limit) malformed('mkv_elements');
  }
  if (pos !== end) malformed();
  return out;
}

function encodeSize(value) {
  if (!Number.isSafeInteger(value) || value < 0) malformed('mkv_size');
  let n = 1;
  while (n < 8 && BigInt(value) >= (1n << BigInt(7 * n)) - 1n) n += 1;
  const out = new Uint8Array(n);
  let x = BigInt(value);
  for (let i = n - 1; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  out[0] |= 1 << (8 - n);
  return out;
}

function encodeElement(idBytes, payload) {
  return concatBytes([idBytes, encodeSize(payload.length), payload]);
}

function collectSimpleTags(bytes, start, end, report, strip, depth = 0) {
  if (depth > 8) return;
  let pos = start;
  while (pos < end) {
    const el = readElement(bytes, pos, end);
    if (el.unknown) malformed('mkv_unknown_size');
    if (el.id === ID_SIMPLETAG) {
      let name = '';
      let p = el.dataStart;
      while (p < el.end) {
        const child = readElement(bytes, p, el.end);
        if (child.unknown) malformed('mkv_unknown_size');
        if (child.id === ID_TAGNAME) name = decodeUtf8(bytes.subarray(child.dataStart, child.end));
        else if (child.id === ID_TAGSTRING && child.end > child.dataStart) reportTag(report, name || 'other', strip);
        else if (child.id === ID_SIMPLETAG) collectSimpleTags(bytes, child.dataStart, child.end, report, strip, depth + 1);
        p = child.end;
      }
    } else if (el.size > 0 && (el.id === 0x1254c367 || el.id === 0x7373 || el.id === 0x63c0 || el.id === 0x67c8)) {
      collectSimpleTags(bytes, el.dataStart, el.end, report, strip, depth + 1);
    }
    pos = el.end;
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processMkv(bytes, strip) {
  const stripping = Boolean(strip);
  const report = newReport();
  if (bytes.length < 16) malformed();
  const header = readElement(bytes, 0, bytes.length);
  if (header.id !== ID_EBML) malformed('mkv_header');
  const headerChildren = listElements(bytes, header.dataStart, header.end, 64);
  let docType = '';
  for (const child of headerChildren) if (child.id === ID_DOCTYPE) docType = decodeUtf8(bytes.subarray(child.dataStart, child.end));
  if (docType !== 'matroska' && docType !== 'webm') malformed('mkv_doctype');
  const segment = readElement(bytes, header.end, bytes.length);
  if (segment.id !== ID_SEGMENT) malformed('mkv_segment');
  if (!segment.unknown && segment.end !== bytes.length) malformed('mkv_trailing');
  const segEnd = segment.unknown ? bytes.length : segment.end;
  const segmentChildren = listElements(bytes, segment.dataStart, segEnd);
  const outChildren = [];

  // Simpler raw slicing: element raw starts at dataStart - headerLen.
  const rawOf = (el) => bytes.subarray(el.dataStart - el.headerLen, el.end);

  const rewriteInfoRaw = (el) => {
    const children = listElements(bytes, el.dataStart, el.end);
    const kept = [];
    for (const child of children) {
      if (child.id === ID_TITLE || child.id === ID_DATEUTC || child.id === ID_SEGMENT_FILENAME || child.id === ID_PREV_FILENAME || child.id === ID_NEXT_FILENAME) {
        if (child.end > child.dataStart) {
          const key = child.id === ID_TITLE ? 'title' : child.id === ID_DATEUTC ? 'date' : 'other';
          reportTag(report, key, stripping);
        }
        const id = child.id === ID_TITLE ? 'mkv.title' : child.id === ID_DATEUTC ? 'mkv.date' : 'mkv.filename';
        addEntry(report, id, child.id === ID_DATEUTC ? 'dates' : 'embedded', stripping);
        continue;
      }
      if (child.id === ID_MUXINGAPP || child.id === ID_WRITINGAPP) {
        if (child.end > child.dataStart) {
          reportTag(report, 'software', stripping);
          addEntry(report, 'mkv.application', 'software', stripping);
        }
        kept.push(encodeElement(child.idBytes, new Uint8Array(0)));
        continue;
      }
      kept.push(rawOf(child));
    }
    return encodeElement(el.idBytes, concatBytes(kept));
  };

  const rewriteTrackEntry = (el) => {
    const children = listElements(bytes, el.dataStart, el.end);
    const kept = [];
    for (const child of children) {
      if (child.id === ID_NAME) {
        if (child.end > child.dataStart) reportTag(report, 'other', stripping);
        addEntry(report, 'mkv.trackname', 'embedded', stripping);
        continue;
      }
      kept.push(rawOf(child));
    }
    return encodeElement(el.idBytes, concatBytes(kept));
  };

  const rewriteTracks = (el) => {
    const children = listElements(bytes, el.dataStart, el.end);
    const kept = children.map((child) => child.id === ID_TRACKENTRY ? rewriteTrackEntry(child) : rawOf(child));
    return encodeElement(el.idBytes, concatBytes(kept));
  };

  for (const child of segmentChildren) {
    if (child.id === ID_INFO) outChildren.push(rewriteInfoRaw(child));
    else if (child.id === ID_TRACKS) outChildren.push(rewriteTracks(child));
    else if (child.id === ID_CLUSTER) outChildren.push(rawOf(child));
    else if (child.id === ID_TAGS) {
      collectSimpleTags(bytes, child.dataStart, child.end, report, stripping);
      addEntry(report, 'mkv.tags', 'embedded', stripping);
    } else if (child.id === ID_ATTACHMENTS) {
      addEntry(report, 'mkv.attachments', 'embedded', stripping);
    } else if (child.id === ID_CHAPTERS) {
      addEntry(report, 'mkv.chapters', 'embedded', stripping);
    } else if (child.id === ID_SEEKHEAD || child.id === ID_CUES || child.id === ID_VOID || child.id === ID_CRC32) {
      // Indexes/padding/CRC become invalid or unnecessary after edits.
    } else {
      addEntry(report, 'mkv.unknown', 'embedded', stripping);
    }
  }
  if (!stripping) return { output: bytes, report, changed: false };
  const newSegment = encodeElement(segment.idBytes, concatBytes(outChildren));
  const output = concatBytes([bytes.subarray(0, header.end), newSegment]);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
