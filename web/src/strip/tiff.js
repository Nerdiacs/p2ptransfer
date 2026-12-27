// Baseline TIFF / DNG metadata sanitizer. Rebuilds IFD tables and compacts
// image strips/tiles, dropping descriptive tags, MakerNotes, metadata
// sub-IFDs, thresholds/previews and unknown tags while preserving image data.
import { addEntry, newReport } from './report.js';
import { classifyExifTag } from './exif.js';
import {
  align, concatBytes, fail, slice, u16be, u32be, u32le, writeU16be, writeU32be, writeU32le,
} from './util.js';

function malformed(code = 'tiff_malformed') { fail(code); }

const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
const MAX_ENTRIES = 512;
const MAX_IFDS = 512;
const MAX_VALUE = 64 * 1024 * 1024;

const STRUCTURAL = new Set([
  0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0107, 0x0108, 0x0109, 0x010a, 0x0111, 0x0112,
  0x0115, 0x0116, 0x0117, 0x0118, 0x0119, 0x011a, 0x011b, 0x011c, 0x011d, 0x011e, 0x011f,
  0x0120, 0x0121, 0x0122, 0x0123, 0x0124, 0x0125, 0x0128, 0x0129, 0x012d, 0x013d, 0x013e,
  0x013f, 0x0140, 0x0141, 0x0142, 0x0143, 0x0144, 0x0145, 0x014a, 0x014c, 0x014e, 0x0150,
  0x0152, 0x0153, 0x0154, 0x0155, 0x0156, 0x0157, 0x0158, 0x0159, 0x015a, 0x015b, 0x015f,
  0x0200, 0x0203, 0x0205, 0x0206, 0x0207, 0x0208, 0x0209, 0x0211, 0x0212, 0x0213, 0x0214,
  0x828d, 0x828e, 0x8773,
]);

const DNG_SENSITIVE = new Map([
  [0xc614, ['exif.model', 'device']], [0xc615, ['exif.model', 'device']],
  [0xc62f, ['exif.serial', 'device']], [0xc65d, ['exif.uniqueid', 'device']],
  [0xc68b, ['tiff.originalfile', 'embedded']], [0xc68c, ['tiff.originalfile', 'embedded']],
  [0xc634, ['exif.makernote', 'embedded']], [0xc6f3, ['tiff.signature', 'embedded']],
  [0xc6f4, ['tiff.signature', 'embedded']], [0xc6f6, ['tiff.profile', 'embedded']],
  [0xc6f8, ['tiff.profile', 'embedded']], [0xc6fe, ['exif.copyright', 'author']],
  [0xc716, ['tag.software', 'software']], [0xc717, ['tag.software', 'software']],
  [0xc718, ['tiff.preview', 'embedded']], [0xc719, ['tiff.preview', 'embedded']],
  [0xc71a, ['tiff.preview', 'embedded']], [0xc71b, ['exif.datetime', 'dates']],
  [0xc71c, ['tiff.digest', 'embedded']], [0xc71d, ['tiff.digest', 'embedded']],
  [0xc7a1, ['tiff.profile', 'device']],
]);

const OFFSET_TAGS = new Map([
  [0x0111, 0x0117], [0x0144, 0x0145],
]);
const POINTER_TAGS = new Set([0x8769, 0x8825, 0xa005]);
const SUBIFD_TAG = 0x014a;
const PREVIEW_TAGS = new Set([0x0201, 0x0202]);

function readU16(b, o, le, code = 'tiff_malformed') {
  if (o < 0 || o + 2 > b.length) malformed(code);
  return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
}
function readU32(b, o, le, code = 'tiff_malformed') {
  if (o < 0 || o + 4 > b.length) malformed(code);
  return le
    ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function parseIfd(bytes, offset, le) {
  if (offset < 8 || offset + 2 > bytes.length) malformed('tiff_ifd');
  const count = readU16(bytes, offset, le);
  if (count > MAX_ENTRIES || offset + 2 + count * 12 + 4 > bytes.length) malformed('tiff_ifd');
  const entries = [];
  for (let i = 0; i < count; i++) {
    const pos = offset + 2 + i * 12;
    const tag = readU16(bytes, pos, le);
    const type = readU16(bytes, pos + 2, le);
    const num = readU32(bytes, pos + 4, le);
    const unit = TYPE_SIZES[type];
    if (!unit) malformed('tiff_type');
    const length = num * unit;
    if (!Number.isSafeInteger(length) || length > MAX_VALUE) malformed('tiff_entry');
    const valuePos = pos + 8;
    let data;
    if (length <= 4) {
      data = bytes.subarray(valuePos, valuePos + length);
    } else {
      const voff = readU32(bytes, valuePos, le);
      if (voff < 8 || voff + length > bytes.length) malformed('tiff_value');
      data = bytes.subarray(voff, voff + length);
    }
    entries.push({ tag, type, count: num, data, length, inline: length <= 4, valuePos });
  }
  const next = readU32(bytes, offset + 2 + count * 12, le);
  return { offset, entries, next };
}

function readUnsigned(data, type, count, le, code = 'tiff_offsets') {
  const out = [];
  const unit = TYPE_SIZES[type];
  if (type !== 3 && type !== 4 && type !== 13) malformed(code);
  if (data.length < count * unit) malformed(code);
  for (let i = 0; i < count; i++) {
    const pos = i * unit;
    if (type === 3) out.push(le ? data[pos] | (data[pos + 1] << 8) : (data[pos] << 8) | data[pos + 1]);
    else out.push(readU32(data, pos, le, code));
  }
  return out;
}

function classifyImage(tag) {
  if (DNG_SENSITIVE.has(tag)) {
    const [id, category] = DNG_SENSITIVE.get(tag);
    return { keep: false, id, category };
  }
  if (STRUCTURAL.has(tag)) return { keep: true };
  if (tag >= 0xc600 && tag <= 0xc7ff) return { keep: true }; // DNG technical/CameraRaw tags
  const info = classifyExifTag(tag, 'ifd0');
  if (info.technical) return { keep: true };
  if (info.id) return { keep: false, id: info.id, category: info.category };
  return { keep: false, id: 'exif.other', category: 'embedded', unknown: true };
}

function reportMetadataNode(node, kind, report, strip, stats) {
  if (kind === 'gps') {
    if (node.entries.length) addEntry(report, 'exif.gps', 'location', strip, node.entries.length);
    if (node.ifd.next) addEntry(report, 'exif.thumbnail', 'embedded', strip);
    return;
  }
  for (const entry of node.entries) {
    const info = classifyExifTag(entry.tag, kind === 'interop' ? 'interop' : 'exif');
    if (info.id) addEntry(report, info.id, info.category, strip);
  }
  if (node.ifd.next) {
    const next = parseIfd(node.bytes, node.ifd.next, node.le);
    addEntry(report, 'exif.thumbnail', 'embedded', strip);
    void next;
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processTiffFile(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 8) malformed();
  let le;
  if (bytes[0] === 0x49 && bytes[1] === 0x49) le = true;
  else if (bytes[0] === 0x4d && bytes[1] === 0x4d) le = false;
  else malformed('tiff_header');
  const magic = readU16(bytes, 2, le);
  if (magic !== 42) malformed(magic === 43 ? 'tiff_unsupported' : 'tiff_header');

  const report = newReport();
  const visited = new Set();
  let nodeCount = 0;

  function parseImageNode(offset, depth) {
    if (depth > 16) malformed('tiff_depth');
    if (offset < 8 || visited.has(offset)) malformed('tiff_cycle');
    visited.add(offset);
    nodeCount += 1;
    if (nodeCount > MAX_IFDS) malformed('tiff_ifds');
    const ifd = parseIfd(bytes, offset, le);
    const node = { offset, entries: [], sub: [], next: null };
    // Metadata pointers: parse for reporting only, drop from output.
    for (const entry of ifd.entries) {
      if (POINTER_TAGS.has(entry.tag)) {
        if (entry.type !== 4 || entry.count !== 1 || entry.data.length !== 4) malformed('tiff_pointer');
        const ptr = readU32(entry.data, 0, le);
        if (ptr) {
          if (visited.has(ptr)) malformed('tiff_cycle');
          visited.add(ptr);
          const kind = entry.tag === 0x8769 ? 'exif' : entry.tag === 0x8825 ? 'gps' : 'interop';
          const ptrIfd = parseIfd(bytes, ptr, le);
          reportMetadataNode({ bytes, le, ifd: ptrIfd, entries: ptrIfd.entries }, kind, report, stripping, {});
        }
        continue;
      }
      if (entry.tag === SUBIFD_TAG) {
        const offsets = readUnsigned(entry.data, entry.type, entry.count, le, 'tiff_subifd');
        const subNodes = [];
        for (const off of offsets) subNodes.push(parseImageNode(off, depth + 1));
        const subEntry = { ...entry, normalizedType: 4, normalizedCount: subNodes.length, isSubIfd: true, subNodes };
        node.sub.push({ entry: subEntry, nodes: subNodes });
        node.entries.push(subEntry);
        continue;
      }
      if (PREVIEW_TAGS.has(entry.tag)) {
        addEntry(report, 'exif.thumbnail', 'embedded', stripping);
        continue;
      }
      const cls = classifyImage(entry.tag);
      if (!cls.keep) {
        if (cls.unknown && stripping) malformed('tiff_unsupported');
        if (cls.id) addEntry(report, cls.id, cls.category, stripping);
        continue;
      }
      node.entries.push({ ...entry, normalizedType: entry.type, normalizedCount: entry.count });
    }
    if (ifd.next) {
      node.next = parseImageNode(ifd.next, depth + 1);
    }
    return node;
  }

  const firstOffset = readU32(bytes, 4, le);
  if (firstOffset < 8) malformed('tiff_ifd');
  const root = parseImageNode(firstOffset, 0);

  // Validate/normalize image data offset arrays and build compacted payload plan.
  const segments = [];
  const allOutputNodes = [];
  function collectOrdered(node) {
    allOutputNodes.push(node);
    for (const child of node.sub) for (const n of child.nodes) collectOrdered(n);
    if (node.next) collectOrdered(node.next);
  }
  collectOrdered(root);

  for (const node of allOutputNodes) {
    // Build lookup of entries by tag for paired offset/count tags.
    const tagMap = new Map();
    for (const entry of node.entries) tagMap.set(entry.tag, entry);
    for (const entry of node.entries) {
      if (OFFSET_TAGS.has(entry.tag)) {
        const countTag = OFFSET_TAGS.get(entry.tag);
        const countsEntry = tagMap.get(countTag);
        if (!countsEntry) malformed('tiff_offsets');
        const offsets = readUnsigned(entry.data, entry.type, entry.count, le, 'tiff_offsets');
        const counts = readUnsigned(countsEntry.data, countsEntry.type, countsEntry.count, le, 'tiff_offsets');
        if (offsets.length !== counts.length || offsets.length === 0) malformed('tiff_offsets');
        const segList = [];
        for (let i = 0; i < offsets.length; i++) {
          const start = offsets[i];
          const len = counts[i];
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(len) || start < 8 || start + len > bytes.length) malformed('tiff_offsets');
          const seg = { start, end: start + len, newOffset: 0 };
          segList.push(seg);
          segments.push(seg);
        }
        entry.normalizedType = 4;
        entry.normalizedCount = offsets.length;
        entry.segmentList = segList;
        entry.isOffsetArray = true;
        entry.offsetData = null;
      }
    }
  }

  if (!stripping) return { output: bytes, report, changed: false };

  // Compute table and out-of-line value layout.
  let cursor = 8;
  for (const node of allOutputNodes) {
    node.newOffset = cursor;
    node.tableSize = 2 + node.entries.length * 12 + 4;
    cursor += node.tableSize;
  }
  cursor = align(cursor, 4);
  for (const node of allOutputNodes) {
    for (const entry of node.entries) {
      let dataLen;
      if (entry.isOffsetArray || entry.isSubIfd) dataLen = entry.normalizedCount * 4;
      else dataLen = TYPE_SIZES[entry.normalizedType] * entry.normalizedCount;
      entry.dataLen = dataLen;
      if (dataLen > 4) {
        entry.newValueOffset = cursor;
        cursor += dataLen;
        cursor = align(cursor, 4);
      } else {
        entry.newValueOffset = 0;
      }
    }
  }
  for (const seg of segments) {
    seg.newOffset = cursor;
    cursor += seg.end - seg.start;
  }
  const output = new Uint8Array(cursor);
  const writeU16le = (buf, pos, v) => { buf[pos] = v & 0xff; buf[pos + 1] = (v >>> 8) & 0xff; };
  const writeU16 = (buf, pos, v) => le ? writeU16le(buf, pos, v) : writeU16be(buf, pos, v);
  const writeU32 = (buf, pos, v) => le ? writeU32le(buf, pos, v) : writeU32be(buf, pos, v);
  // Header.
  output[0] = le ? 0x49 : 0x4d;
  output[1] = le ? 0x49 : 0x4d;
  if (le) {
    output[2] = 42; output[3] = 0;
    writeU32le(output, 4, root.newOffset);
  } else {
    output[2] = 0; output[3] = 42;
    writeU32be(output, 4, root.newOffset);
  }

  function buildEntryData(entry) {
    if (entry.isOffsetArray) {
      const data = new Uint8Array(entry.segmentList.length * 4);
      for (let i = 0; i < entry.segmentList.length; i++) writeU32(data, i * 4, entry.segmentList[i].newOffset);
      return data;
    }
    if (entry.isSubIfd) {
      const data = new Uint8Array(entry.subNodes.length * 4);
      for (let i = 0; i < entry.subNodes.length; i++) writeU32(data, i * 4, entry.subNodes[i].newOffset);
      return data;
    }
    if (entry.data.length === entry.dataLen) return entry.data;
    const data = new Uint8Array(entry.dataLen);
    data.set(entry.data.subarray(0, Math.min(entry.data.length, entry.dataLen)));
    return data;
  }

  for (const node of allOutputNodes) {
    const base = node.newOffset;
    writeU16(output, base, node.entries.length);
    for (let i = 0; i < node.entries.length; i++) {
      const entry = node.entries[i];
      const pos = base + 2 + i * 12;
      writeU16(output, pos, entry.tag);
      writeU16(output, pos + 2, entry.normalizedType);
      writeU32(output, pos + 4, entry.normalizedCount);
      const data = buildEntryData(entry);
      if (data.length <= 4) {
        output.set(data, pos + 8);
      } else {
        if (data.length !== entry.dataLen) malformed('tiff_entry_size');
        writeU32(output, pos + 8, entry.newValueOffset);
        output.set(data, entry.newValueOffset);
      }
    }
    const nextOffset = node.next ? node.next.newOffset : 0;
    writeU32(output, base + 2 + node.entries.length * 12, nextOffset);
  }
  for (const seg of segments) {
    output.set(bytes.subarray(seg.start, seg.end), seg.newOffset);
  }
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
