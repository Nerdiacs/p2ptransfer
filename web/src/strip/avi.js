// AVI/RIFF metadata sanitizer. INFO lists, stream names, digitization dates,
// XMP/ID3 and unknown metadata chunks are dropped; stream data and indexes are
// copied byte-for-byte and RIFF/LIST sizes are rebuilt.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import { concatBytes, fail, fourcc, u32le, writeU32le, decodeUtf8 } from './util.js';

function malformed(code = 'avi_malformed') { fail(code); }

const INFO_KEYS = {
  INAM: 'title', IART: 'artist', ICMT: 'comment', ICRD: 'date', ISFT: 'software',
  IENG: 'engineer', ICOP: 'copyright', IGNR: 'genre', IPRD: 'album', ITRK: 'track',
  IKEY: 'other', ISBJ: 'comment', ISRC: 'other', ICMS: 'author',
};
const SAFE_IDS = new Set([
  'avih', 'strh', 'strf', 'idx1', 'JUNK', 'dmlh', 'vprp', 'indx', 'rec ', 'pal ', 'indx',
]);

function parseRiff(bytes, start, end, depth = 0) {
  if (depth > 8) malformed('avi_depth');
  const nodes = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) malformed();
    const id = fourcc(bytes, pos, 'avi_malformed');
    const size = u32le(bytes, pos + 4, 'avi_malformed');
    const dataStart = pos + 8;
    if (size > end - dataStart) malformed('avi_size');
    const padded = size + (size & 1);
    if (dataStart + padded > end) malformed('avi_pad');
    if (id === 'LIST') {
      if (size < 4) malformed();
      const type = fourcc(bytes, dataStart, 'avi_malformed');
      const children = parseRiff(bytes, dataStart + 4, dataStart + size, depth + 1);
      nodes.push({ id, type, children, raw: bytes.subarray(pos, dataStart + padded) });
    } else {
      nodes.push({ id, data: bytes.subarray(dataStart, dataStart + size), raw: bytes.subarray(pos, dataStart + padded) });
    }
    pos = dataStart + padded;
    if (nodes.length > 500000) malformed('avi_nodes');
  }
  if (pos !== end) malformed();
  return nodes;
}

function reportInfo(bytes, node, report, strip) {
  let pos = node.dataStart || 0;
  // INFO list children are parsed as anonymous leaf nodes during parseRiff.
  for (const child of node.children || []) {
    if (!child.data) continue;
    if (child.id === 'LIST') continue;
    const value = child.data;
    if (value.some((b) => b !== 0 && b !== 0x20)) reportTag(report, INFO_KEYS[child.id] || 'other', strip);
  }
}

function serializeNode(node) {
  if (node.id !== 'LIST') return node.raw;
  const parts = [];
  for (const child of node.children) parts.push(serializeNode(child));
  const body = concatBytes([Uint8Array.from([node.type.charCodeAt(0), node.type.charCodeAt(1), node.type.charCodeAt(2), node.type.charCodeAt(3)]), ...parts]);
  const pad = body.length & 1;
  const out = new Uint8Array(8 + body.length + pad);
  out[0] = 0x4c; out[1] = 0x49; out[2] = 0x53; out[3] = 0x54;
  writeU32le(out, 4, body.length);
  out.set(body, 8);
  return out;
}

function filterNodes(nodes, report, strip, inHeaders = false) {
  const kept = [];
  for (const node of nodes) {
    if (node.id === 'LIST') {
      if (node.type === 'INFO') {
        reportInfo(null, node, report, strip);
        addEntry(report, 'tag.avi.info', 'embedded', strip);
        continue;
      }
      if (node.type === 'movi') {
        kept.push(node);
        continue;
      }
      if (node.type === 'hdrl' || node.type === 'strl' || node.type === 'odml') {
        kept.push({ ...node, children: filterNodes(node.children, report, strip, true) });
        continue;
      }
      if (node.type === 'strl') {
        kept.push(node);
        continue;
      }
      addEntry(report, 'tag.avi.list', 'embedded', strip);
      continue;
    }
    if (node.id === 'strn' || node.id === 'strd') {
      if (node.data.some((b) => b !== 0 && b !== 0x20)) reportTag(report, 'other', strip);
      addEntry(report, 'tag.avi.streamname', 'embedded', strip);
      continue;
    }
    if (node.id === 'IDIT') {
      if (node.data.some((b) => b !== 0)) reportTag(report, 'date', strip);
      addEntry(report, 'tag.avi.idit', 'dates', strip);
      continue;
    }
    if (node.id === '_PMX' || node.id === 'XMP ' || node.id === 'ID3 ' || node.id === 'id3 ') {
      addEntry(report, /XMP|_PMX/i.test(node.id) ? 'xmp' : 'tag.id3v2', 'embedded', strip);
      continue;
    }
    if (node.id === 'JUNK' || SAFE_IDS.has(node.id)) {
      kept.push(node);
      continue;
    }
    addEntry(report, 'tag.avi.unknown', 'embedded', strip);
  }
  return kept;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processAvi(bytes, strip) {
  const stripping = Boolean(strip);
  const report = newReport();
  if (bytes.length < 12) malformed();
  const riffs = [];
  let pos = 0;
  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) malformed();
    if (fourcc(bytes, pos, 'avi_malformed') !== 'RIFF') malformed('avi_riff');
    const size = u32le(bytes, pos + 4, 'avi_malformed');
    const end = pos + 8 + size;
    if (end > bytes.length || size < 4) malformed('avi_size');
    const form = fourcc(bytes, pos + 8, 'avi_malformed');
    if (form !== 'AVI ' && form !== 'AVIX') malformed('avi_form');
    const children = parseRiff(bytes, pos + 12, end);
    const kept = filterNodes(children, report, stripping);
    riffs.push({ form, kept, start: pos, end });
    pos = end;
    if (riffs.length > 1000) malformed('avi_riffs');
  }
  if (!stripping) return { output: bytes, report, changed: false };
  const parts = [];
  for (const riff of riffs) {
    const body = concatBytes([Uint8Array.from([riff.form.charCodeAt(0), riff.form.charCodeAt(1), riff.form.charCodeAt(2), riff.form.charCodeAt(3)]), ...riff.kept.map(serializeNode)]);
    const head = new Uint8Array(8);
    head[0] = 0x52; head[1] = 0x49; head[2] = 0x46; head[3] = 0x46;
    writeU32le(head, 4, body.length);
    parts.push(head, body);
  }
  const output = concatBytes(parts);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
