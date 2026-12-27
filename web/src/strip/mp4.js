// Progressive MP4/M4A ISOBMFF sanitizer. Removes user-data/meta/XMP boxes,
// zeros creation/modification timestamps, preserves codec/sample structures,
// and rewrites chunk offsets when mdat moves. Fragmented/encrypted files and
// chapter/timed-metadata tracks fail closed.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import {
  concatBytes, fail, fourcc, slice, startsWithAscii, u32be, u64be, writeU32be, writeU64be,
} from './util.js';

function malformed(code = 'mp4_malformed') { fail(code); }

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'tref', 'udta']);
const TAG_TYPES = {
  '\u00a9nam': 'title', '\u00a9ART': 'artist', '\u00a9alb': 'album',
  '\u00a9day': 'date', '\u00a9cmt': 'comment', '\u00a9too': 'software',
  '\u00a9wrt': 'composer', '\u00a9gen': 'genre', 'cprt': 'copyright',
  '\u00a9xyz': 'location', '\u00a9grp': 'other', '\u00a9lyr': 'lyrics',
  'aART': 'albumartist', '\u00a9nrt': 'other', '\u00a9pub': 'publisher',
};
const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';

function parseBoxes(bytes, start, end, depth = 0) {
  if (depth > 16) malformed('mp4_depth');
  const boxes = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) malformed();
    const size32 = u32be(bytes, pos, 'mp4_malformed');
    const type = fourcc(bytes, pos + 4, 'mp4_malformed');
    let headerLen = 8;
    let size = size32;
    if (size32 === 1) {
      if (pos + 16 > end) malformed();
      size = u64be(bytes, pos + 8, 'mp4_malformed');
      headerLen = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (type === 'uuid') headerLen += 16;
    if (!Number.isSafeInteger(size) || size < headerLen || pos + size > end) malformed('mp4_box');
    const box = {
      type, start: pos, size, headerLen, dataStart: pos + headerLen, end: pos + size,
      raw: bytes.subarray(pos, pos + size),
    };
    if (type === 'uuid') box.usertype = bytes.subarray(pos + (headerLen - 16), pos + headerLen);
    if (CONTAINERS.has(type)) {
      box.children = parseBoxes(bytes, box.dataStart, box.end, depth + 1);
    }
    boxes.push(box);
    if (boxes.length > 200000) malformed('mp4_boxes');
    pos += size;
  }
  if (pos !== end) malformed();
  return boxes;
}

function scanIlst(bytes, start, end, report, strip, depth = 0) {
  if (depth > 8) return;
  let pos = start;
  while (pos + 8 <= end) {
    const size = u32be(bytes, pos);
    const type = fourcc(bytes, pos + 4);
    if (size < 8 || pos + size > end) return;
    const dataStart = pos + 8;
    if (type === 'metadata' || type === 'ilst') {
      scanIlst(bytes, dataStart, pos + size, report, strip, depth + 1);
    } else if (Object.hasOwn(TAG_TYPES, type)) {
      reportTag(report, TAG_TYPES[type], strip);
    } else if (type === '----') {
      // Freeform atom: mean/name/value children.
      reportTag(report, 'other', strip);
    }
    pos += size;
  }
}

function scanMeta(bytes, box, report, strip) {
  // meta is a FullBox (4-byte version/flags) containing hdlr/ilst/keys.
  let start = box.dataStart + 4;
  if (!(start + 8 <= box.end)) return;
  let pos = start;
  while (pos + 8 <= box.end) {
    const size = u32be(bytes, pos);
    const type = fourcc(bytes, pos + 4);
    if (size < 8 || pos + size > box.end) return;
    if (type === 'ilst' || type === 'keys') scanIlst(bytes, pos + 8, pos + size, report, strip);
    if (type === 'hdlr') { /* container */ }
    pos += size;
  }
}

function reportTagsInBox(bytes, box, report, strip) {
  if (box.type === 'udta') {
    for (const child of box.children || []) {
      if (child.type === 'meta') scanMeta(bytes, child, report, strip);
      else if (Object.hasOwn(TAG_TYPES, child.type)) reportTag(report, TAG_TYPES[child.type], strip);
      else if (child.type === 'ilst') scanIlst(bytes, child.dataStart, child.end, report, strip);
      else if (child.type === 'XMP_' || child.type === 'xml ' || child.type === 'chpl') addEntry(report, child.type === 'chpl' ? 'mp4.chapters' : 'xmp', 'embedded', strip);
    }
  } else if (box.type === 'meta') {
    scanMeta(bytes, box, report, strip);
  }
}

function handlerType(bytes, trak) {
  for (const mdia of trak.children || []) {
    if (mdia.type !== 'mdia') continue;
    for (const hdlr of mdia.children || []) {
      if (hdlr.type !== 'hdlr' || hdlr.end - hdlr.dataStart < 12) continue;
      return fourcc(bytes, hdlr.dataStart + 8);
    }
  }
  return '';
}

function hasBox(box, type) {
  if (box.type === type) return true;
  for (const child of box.children || []) if (hasBox(child, type)) return true;
  return false;
}

function reportDates(bytes, box, report, strip) {
  const p = box.dataStart;
  if (p + 4 > box.end) malformed();
  const version = bytes[p];
  if (version === 0) {
    if (p + 12 > box.end) malformed();
    const c = u32be(bytes, p + 4), m = u32be(bytes, p + 8);
    if (c !== 0 || m !== 0) addEntry(report, 'mp4.dates', 'dates', strip);
  } else if (version === 1) {
    if (p + 20 > box.end) malformed();
    const c = u64be(bytes, p + 4), m = u64be(bytes, p + 12);
    if (c !== 0 || m !== 0) addEntry(report, 'mp4.dates', 'dates', strip);
  } else malformed('mp4_fullbox');
}

function rewriteDates(box) {
  const raw = box.raw.slice();
  const p = box.headerLen;
  if (raw.length < p + 4) malformed();
  const version = raw[p];
  if (version === 0) {
    if (p + 12 > raw.length) malformed();
    writeU32be(raw, p + 4, 0);
    writeU32be(raw, p + 8, 0);
  } else if (version === 1) {
    if (p + 20 > raw.length) malformed();
    writeU64be(raw, p + 4, 0);
    writeU64be(raw, p + 12, 0);
  } else malformed('mp4_fullbox');
  return raw;
}

function isMetadataAtom(type) {
  return type === 'XMP_' || type === 'xml ' || type === 'chpl' || type === 'ID32' || (type.charCodeAt(0) === 0xa9);
}

function isMetadataLeaf(type) {
  return type === 'udta' || type === 'meta' || type === 'uuid' || type === 'free' || type === 'skip' || type === 'wide' || isMetadataAtom(type);
}

function validateAndReport(bytes, boxes, report, strip, depth = 0) {
  for (const box of boxes) {
    const { type } = box;
    if (type === 'moof' || type === 'mvex' || type === 'sidx' || type === 'tfra') malformed('mp4_fragmented');
    if (type === 'pssh' || type === 'sinf' || type === 'enca' || type === 'encv' || type === 'encs') malformed('mp4_encrypted');
    if (type === 'meta') {
      reportTagsInBox(bytes, box, report, strip);
      addEntry(report, 'mp4.meta', 'embedded', strip);
    } else if (type === 'udta') {
      reportTagsInBox(bytes, box, report, strip);
      addEntry(report, 'mp4.userdata', 'embedded', strip);
    } else if (type === 'uuid') {
      const hex = Array.from(box.usertype || [], (b) => b.toString(16).padStart(2, '0')).join('');
      addEntry(report, hex === XMP_UUID ? 'xmp' : 'mp4.uuid', 'embedded', strip);
    } else if (isMetadataAtom(type)) {
      addEntry(report, type === 'XMP_' || type === 'xml ' ? 'xmp' : 'mp4.meta', 'embedded', strip);
    } else if (type === 'mvhd' || type === 'tkhd' || type === 'mdhd') {
      reportDates(bytes, box, report, strip);
    } else if (type === 'chap') {
      malformed('mp4_chapters');
    } else if (type === 'trak') {
      for (const child of box.children || []) {
        if (child.type === 'tref' && (child.children || []).some((c) => c.type === 'chap')) malformed('mp4_chapters');
      }
      const hdlr = handlerType(bytes, box);
      if (hdlr === 'meta' || hdlr === 'mdta' || hdlr === 'chap') malformed('mp4_metadata_track');
    }
    if (box.children && type !== 'udta' && type !== 'meta') {
      validateAndReport(bytes, box.children, report, strip, depth + 1);
    }
  }
}

function boxSize(box, bytes) {
  if (isMetadataLeaf(box.type) && box.type !== 'meta' && box.type !== 'udta' && box.type !== 'uuid') return 0;
  if (box.type === 'udta' || box.type === 'meta' || box.type === 'uuid' || isMetadataAtom(box.type)) return 0;
  if (box.children) {
    let total = 16; // reserve max header? compute exact below
    let childTotal = 0;
    for (const child of box.children) childTotal += boxSize(child, bytes);
    total = (childTotal + 8 <= 0xffffffff ? 8 : 16) + childTotal;
    return total;
  }
  return box.size;
}

function serializeBox(box, bytes, offsetMap, report) {
  if (box.type === 'udta' || box.type === 'meta' || box.type === 'uuid' || box.type === 'free' || box.type === 'skip' || box.type === 'wide' || isMetadataAtom(box.type)) return [];
  if (box.type === 'stco' || box.type === 'co64') {
    const raw = box.raw.slice();
    const p = box.headerLen;
    const entryCount = u32be(raw, p + 4);
    const entrySize = box.type === 'stco' ? 4 : 8;
    const entriesStart = p + 8;
    if (entryCount > 10000000 || entriesStart + entryCount * entrySize > raw.length) malformed('mp4_stco');
    for (let i = 0; i < entryCount; i++) {
      const pos = entriesStart + i * entrySize;
      const oldOff = box.type === 'stco' ? u32be(raw, pos) : u64be(raw, pos);
      const newOff = offsetMap(oldOff);
      if (box.type === 'stco') {
        if (newOff > 0xffffffff) malformed('mp4_offset_overflow');
        writeU32be(raw, pos, newOff);
      } else writeU64be(raw, pos, newOff);
    }
    return [raw];
  }
  if (box.type === 'mvhd' || box.type === 'tkhd' || box.type === 'mdhd') {
    return [rewriteDates(box)];
  }
  if (box.children) {
    const parts = [];
    for (const child of box.children) parts.push(...serializeBox(child, bytes, offsetMap, report));
    const payload = concatBytes(parts);
    const size = 8 + payload.length;
    const head = new Uint8Array(8);
    if (size <= 0xffffffff) {
      writeU32be(head, 0, size);
    } else {
      const big = new Uint8Array(16);
      writeU32be(big, 0, 1);
      for (let i = 0; i < 4; i++) big[4 + i] = box.type.charCodeAt(i) & 0xff;
      writeU64be(big, 8, 16 + payload.length);
      return [big, payload];
    }
    for (let i = 0; i < 4; i++) head[4 + i] = box.type.charCodeAt(i) & 0xff;
    return [head, payload];
  }
  return [box.raw];
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processMp4(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 16) malformed();
  const boxes = parseBoxes(bytes, 0, bytes.length);
  if (!boxes.some((b) => b.type === 'ftyp') || !boxes.some((b) => b.type === 'moov') || !boxes.some((b) => b.type === 'mdat')) malformed('mp4_structure');
  const report = newReport();
  validateAndReport(bytes, boxes, report, stripping);
  if (!stripping) return { output: bytes, report, changed: false };

  // Measure the new tree, excluding dropped metadata/padding boxes.
  let total = 0;
  const sizes = new Map();
  for (const box of boxes) {
    const size = boxSize(box, bytes);
    sizes.set(box, size);
    total += size;
  }
  // Determine new positions of kept top-level boxes.
  const newPositions = new Map();
  let newCursor = 0;
  for (const box of boxes) {
    const size = sizes.get(box);
    if (size > 0) { newPositions.set(box, newCursor); newCursor += size; }
  }
  const oldMdats = boxes.filter((b) => b.type === 'mdat');
  const offsetMap = (oldOff) => {
    for (const mdat of oldMdats) {
      if (oldOff >= mdat.start && oldOff <= mdat.end) {
        return oldOff - mdat.start + newPositions.get(mdat);
      }
    }
    malformed('mp4_offset');
  };
  const parts = [];
  for (const box of boxes) {
    if (sizes.get(box) === 0) continue;
    const serialized = serializeBox(box, bytes, offsetMap, report);
    // Verify measured size matches serialization.
    let len = 0;
    for (const p of serialized) len += p.length;
    if (len !== sizes.get(box)) malformed('mp4_size');
    parts.push(...serialized);
  }
  const output = concatBytes(parts);
  if (output.length !== total) malformed('mp4_size');
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
