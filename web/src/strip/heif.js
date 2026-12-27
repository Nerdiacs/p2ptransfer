// HEIF/AVIF (ISOBMFF image) sanitizer. Removes Exif/XMP/metadata items and
// thumbnails, compacts mdat/idat item data, and rewrites item tables and
// extents. Image item payloads and codec property data are kept verbatim.
import { addEntry, newReport } from './report.js';
import {
  concatBytes, fail, fourcc, u16be, u32be, u64be,
  writeU16be, writeU32be, writeU64be, decodeUtf8,
} from './util.js';

function malformed(code = 'heif_malformed') { fail(code); }

function parseBoxList(bytes, start, end) {
  const boxes = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) malformed();
    const size32 = u32be(bytes, pos);
    const type = fourcc(bytes, pos + 4);
    let headerLen = 8;
    let size = size32;
    if (size32 === 1) {
      if (pos + 16 > end) malformed();
      size = u64be(bytes, pos + 8);
      headerLen = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (!Number.isSafeInteger(size) || size < headerLen || pos + size > end) malformed();
    boxes.push({ type, start: pos, size, headerLen, dataStart: pos + headerLen, end: pos + size, raw: bytes.subarray(pos, pos + size) });
    pos += size;
    if (boxes.length > 100000) malformed('heif_boxes');
  }
  if (pos !== end) malformed();
  return boxes;
}

function writeBox(type, payload) {
  const size = 8 + payload.length;
  if (size > 0xffffffff) malformed('heif_size');
  const out = new Uint8Array(size);
  writeU32be(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(payload, 8);
  return out;
}

function parseInfe(bytes, box) {
  const data = bytes.subarray(box.dataStart, box.end);
  if (data.length < 12) malformed('heif_infe');
  const version = data[0];
  let pos = 4;
  let id, type;
  if (version === 2) {
    id = u16be(data, pos); type = fourcc(data, pos + 4);
    pos += 8;
  } else if (version === 3) {
    if (data.length < 14) malformed('heif_infe');
    id = u32be(data, pos); type = fourcc(data, pos + 6);
    pos += 10;
  } else malformed('heif_infe_version');
  let nameEnd = pos;
  while (nameEnd < data.length && data[nameEnd] !== 0) nameEnd += 1;
  if (nameEnd >= data.length) malformed('heif_infe');
  pos = nameEnd + 1;
  let contentType = '';
  if (type === 'mime') {
    let ctEnd = pos;
    while (ctEnd < data.length && data[ctEnd] !== 0) ctEnd += 1;
    if (ctEnd >= data.length) malformed('heif_infe');
    contentType = decodeUtf8(data.subarray(pos, ctEnd)).toLowerCase();
  }
  return { id, type, contentType, raw: box.raw };
}

function parseIinf(bytes, box) {
  const data = bytes.subarray(box.dataStart, box.end);
  if (data.length < 4) malformed('heif_iinf');
  const version = data[0];
  const flags = data.subarray(1, 4);
  let pos = 4;
  if (pos + (version === 0 ? 2 : 4) > data.length) malformed('heif_iinf');
  const count = version === 0 ? u16be(data, pos) : u32be(data, pos);
  pos += version === 0 ? 2 : 4;
  const items = [];
  while (pos < data.length) {
    if (pos + 8 > data.length) malformed('heif_iinf');
    const size = u32be(data, pos);
    const type = fourcc(data, pos + 4);
    if (size < 8 || pos + size > data.length) malformed('heif_iinf');
    const child = { type, start: pos, headerLen: 8, dataStart: pos + 8, end: pos + size, raw: data.subarray(pos, pos + size) };
    if (type === 'infe') items.push(parseInfe(data, child));
    pos += size;
    if (items.length > 100000) malformed('heif_iinf');
  }
  if (pos !== data.length || items.length !== count) malformed('heif_iinf');
  return { version, flags, items };
}

function encodeIinf(version, flags, items) {
  if (items.length > 0xffff && version === 0) malformed('heif_iinf');
  const countLen = version === 0 ? 2 : 4;
  const head = new Uint8Array(4 + countLen);
  head[0] = version; head.set(flags, 1);
  if (version === 0) writeU16be(head, 4, items.length);
  else writeU32be(head, 4, items.length);
  return writeBox('iinf', concatBytes([head, ...items.map((it) => it.raw)]));
}

function parseIref(bytes, box) {
  const data = bytes.subarray(box.dataStart, box.end);
  if (data.length < 4) malformed('heif_iref');
  const version = data[0];
  const flags = data.subarray(1, 4);
  const width = version === 0 ? 2 : 4;
  let pos = 4;
  const refs = [];
  while (pos < data.length) {
    if (pos + 8 > data.length) malformed('heif_iref');
    const size = u32be(data, pos);
    const type = fourcc(data, pos + 4);
    if (size < 8 + width + 2 || pos + size > data.length) malformed('heif_iref');
    let p = pos + 8;
    const from = width === 2 ? u16be(data, p) : u32be(data, p);
    p += width;
    const count = u16be(data, p); p += 2;
    if (p + count * width !== pos + size) malformed('heif_iref');
    const to = [];
    for (let i = 0; i < count; i++) {
      to.push(width === 2 ? u16be(data, p) : u32be(data, p));
      p += width;
    }
    if (to.length > 100000) malformed('heif_iref');
    refs.push({ type, from, to });
    pos += size;
  }
  if (pos !== data.length) malformed();
  return { version, flags, refs };
}

function encodeIref(version, flags, refs) {
  const width = version === 0 ? 2 : 4;
  const parts = [];
  for (const ref of refs) {
    if (ref.to.length > 0xffff) malformed('heif_iref');
    const payload = new Uint8Array(width + 2 + ref.to.length * width);
    let p = 0;
    if (width === 2) { writeU16be(payload, p, ref.from); p += 2; }
    else { writeU32be(payload, p, ref.from); p += 4; }
    writeU16be(payload, p, ref.to.length); p += 2;
    for (const id of ref.to) {
      if (width === 2) { writeU16be(payload, p, id); p += 2; }
      else { writeU32be(payload, p, id); p += 4; }
    }
    parts.push(writeBox(ref.type, payload));
  }
  const head = new Uint8Array(4);
  head[0] = version; head.set(flags, 1);
  return writeBox('iref', concatBytes([head, ...parts]));
}

function readVar(bytes, pos, size, code) {
  if (size === 0) return { value: 0, pos };
  if (size > 8 || pos + size > bytes.length) malformed(code);
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + bytes[pos + i];
  if (!Number.isSafeInteger(v)) malformed(code);
  return { value: v, pos: pos + size };
}


function parseIloc(bytes, box) {
  const data = bytes.subarray(box.dataStart, box.end);
  if (data.length < 8) malformed('heif_iloc');
  const version = data[0];
  const offsetSize = data[4] >> 4;
  const lengthSize = data[4] & 0x0f;
  const baseOffsetSize = data[5] >> 4;
  const indexSize = (version === 1 || version === 2) ? (data[5] & 0x0f) : 0;
  for (const size of [offsetSize, lengthSize, baseOffsetSize, indexSize]) {
    if (size !== 0 && size !== 4 && size !== 8) malformed('heif_iloc');
  }
  let pos = 6;
  if (pos + (version < 2 ? 2 : 4) > data.length) malformed('heif_iloc');
  const count = version < 2 ? u16be(data, pos) : u32be(data, pos);
  pos += version < 2 ? 2 : 4;
  if (count > 100000) malformed('heif_iloc');
  const maxExtents = 100000;
  const extentFieldBytes = offsetSize + lengthSize
    + ((version === 1 || version === 2) && indexSize > 0 ? indexSize : 0);
  let totalExtents = 0;
  const items = [];
  for (let i = 0; i < count; i++) {
    let id;
    if (version < 2) { if (pos + 2 > data.length) malformed('heif_iloc'); id = u16be(data, pos); pos += 2; }
    else { if (pos + 4 > data.length) malformed('heif_iloc'); id = u32be(data, pos); pos += 4; }
    let method = 0;
    if (version === 1 || version === 2) {
      if (pos + 2 > data.length) malformed('heif_iloc');
      method = u16be(data, pos) & 0x0f; pos += 2;
    }
    if (pos + 2 > data.length) malformed('heif_iloc');
    const dataReferenceIndex = u16be(data, pos); pos += 2;
    const base = readVar(data, pos, baseOffsetSize, 'heif_iloc'); pos = base.pos;
    if (pos + 2 > data.length) malformed('heif_iloc');
    const extentCount = u16be(data, pos); pos += 2;
    // Reject zero-byte extent fields before iterating: otherwise a tiny box
    // with a large extent count spins without consuming input.
    if (extentCount > 0 && extentFieldBytes === 0) malformed('heif_iloc');
    if (extentCount > 0 && pos + extentCount * extentFieldBytes > data.length) malformed('heif_iloc');
    totalExtents += extentCount;
    if (totalExtents > maxExtents) malformed('heif_iloc');
    const extents = [];
    for (let j = 0; j < extentCount; j++) {
      let index = 0;
      if ((version === 1 || version === 2) && indexSize > 0) {
        const r = readVar(data, pos, indexSize, 'heif_iloc'); index = r.value; pos = r.pos;
      }
      const off = readVar(data, pos, offsetSize, 'heif_iloc'); pos = off.pos;
      const len = readVar(data, pos, lengthSize, 'heif_iloc'); pos = len.pos;
      extents.push({ index, offset: off.value, length: len.value });
    }
    items.push({ id, method, dataReferenceIndex, baseOffset: base.value, extents });
  }
  if (pos !== data.length) malformed('heif_iloc');
  return { version, items };
}

function encodeIloc(items) {
  const use32 = items.some((it) => it.id > 0xffff);
  const version = use32 ? 2 : 1;
  const countSize = use32 ? 4 : 2;
  if (!use32 && items.length > 0xffff) malformed('heif_iloc');
  const parts = [];
  const prefix = new Uint8Array(4 + 2 + countSize);
  prefix[0] = version;
  prefix[4] = (8 << 4) | 8;
  prefix[5] = 0;
  if (use32) writeU32be(prefix, 6, items.length);
  else writeU16be(prefix, 6, items.length);
  parts.push(prefix);
  for (const item of items) {
    if (item.extents.length > 0xffff) malformed('heif_iloc');
    const idSize = use32 ? 4 : 2;
    const payload = new Uint8Array(idSize + 2 + 2 + 2 + item.extents.length * 16);
    let p = 0;
    if (use32) { writeU32be(payload, p, item.id); p += 4; }
    else { writeU16be(payload, p, item.id); p += 2; }
    writeU16be(payload, p, item.method); p += 2;
    writeU16be(payload, p, item.dataReferenceIndex); p += 2;
    writeU16be(payload, p, item.extents.length); p += 2;
    for (const ext of item.extents) {
      writeU64be(payload, p, ext.offset); p += 8;
      writeU64be(payload, p, ext.length); p += 8;
    }
    parts.push(payload);
  }
  return writeBox('iloc', concatBytes(parts));
}

function parsePitm(bytes, box) {
  const data = bytes.subarray(box.dataStart, box.end);
  if (data.length < 6) malformed('heif_pitm');
  if (data[0] === 0) return u16be(data, 4);
  if (data[0] === 1) {
    if (data.length < 8) malformed('heif_pitm');
    return u32be(data, 4);
  }
  malformed('heif_pitm');
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processHeif(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 16) malformed();
  const top = parseBoxList(bytes, 0, bytes.length);
  if (!top.some((b) => b.type === 'ftyp') || !top.some((b) => b.type === 'meta')) malformed('heif_structure');
  for (const box of top) {
    if (!['ftyp', 'meta', 'mdat', 'free', 'skip', 'wide', 'uuid'].includes(box.type)) malformed('heif_unsupported');
  }
  const metaBox = top.find((b) => b.type === 'meta');
  if (metaBox.end - metaBox.dataStart < 4) malformed();
  const metaFull = bytes.subarray(metaBox.dataStart, metaBox.dataStart + 4);
  const metaChildren = parseBoxList(bytes, metaBox.dataStart + 4, metaBox.end);
  for (const child of metaChildren) {
    if (!['iinf', 'iloc', 'iref', 'pitm', 'idat', 'hdlr', 'iprp', 'dinf'].includes(child.type)) malformed('heif_unsupported');
  }
  const report = newReport();

  const iinfBox = metaChildren.find((b) => b.type === 'iinf');
  const ilocBox = metaChildren.find((b) => b.type === 'iloc');
  const irefBox = metaChildren.find((b) => b.type === 'iref');
  const pitmBox = metaChildren.find((b) => b.type === 'pitm');
  const idatBox = metaChildren.find((b) => b.type === 'idat');
  if (!iinfBox || !ilocBox || !pitmBox) malformed('heif_required');
  const iinf = parseIinf(bytes, iinfBox);
  const iloc = parseIloc(bytes, ilocBox);
  const iref = irefBox ? parseIref(bytes, irefBox) : null;
  const pitm = parsePitm(bytes, pitmBox);
  const itemsById = new Map(iinf.items.map((it) => [it.id, it]));
  if (iloc.items.some((it) => !itemsById.has(it.id))) malformed('heif_item_mismatch');
  if (!itemsById.has(pitm)) malformed('heif_primary');

  const dropped = new Set();
  const dropReason = new Map();
  const markDrop = (id, reason) => { if (!dropped.has(id)) { dropped.add(id); dropReason.set(id, reason); } };
  if (iref) for (const ref of iref.refs) if (ref.type === 'thmb') markDrop(ref.from, 'heif.thumbnail');
  for (const item of iinf.items) {
    if (item.type === 'Exif') markDrop(item.id, 'heif.exif');
    else if (item.type === 'mime') markDrop(item.id, /xmp|rdf/.test(item.contentType) ? 'xmp' : 'heif.metadata');
    else if (item.type === 'uri ' || item.type === 'url ') markDrop(item.id, 'heif.metadata');
  }
  if (dropped.has(pitm)) malformed('heif_primary');
  const reasonCounts = new Map();
  for (const id of dropped) if (itemsById.has(id)) {
    const reason = dropReason.get(id) || 'heif.metadata';
    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
  }
  for (const [reason, count] of reasonCounts) addEntry(report, reason, 'embedded', stripping, count);

  for (const box of top) {
    if (box.type === 'uuid') addEntry(report, 'xmp', 'embedded', stripping);
    else if (!['ftyp', 'meta', 'mdat', 'free', 'skip', 'wide'].includes(box.type)) addEntry(report, 'heif.unknown', 'embedded', stripping);
  }
  for (const child of metaChildren) {
    if (!['iinf', 'iloc', 'iref', 'pitm', 'idat', 'hdlr', 'iprp', 'dinf'].includes(child.type)) {
      addEntry(report, 'heif.unknown', 'embedded', stripping);
    }
  }

  const mdatBoxes = top.filter((b) => b.type === 'mdat');
  if (mdatBoxes.length > 1) malformed('heif_multi_mdat');
  const mdatBox = mdatBoxes[0] || null;
  const idatStart = idatBox ? idatBox.dataStart : 0;
  const idatEnd = idatBox ? idatBox.end : 0;
  const keptItems = [];
  const ranges0 = [];
  const ranges1 = [];
  for (const item of iloc.items) {
    if (dropped.has(item.id)) continue;
    if (item.method !== 0 && item.method !== 1) malformed('heif_construction');
    if (item.dataReferenceIndex !== 0) malformed('heif_external');
    const kept = { id: item.id, method: item.method, dataReferenceIndex: 0, baseOffset: 0, extents: [] };
    for (const src of item.extents) {
      const start = item.method === 0
        ? item.baseOffset + src.offset
        : idatStart + item.baseOffset + src.offset;
      let end;
      if (src.length === 0) end = item.method === 0 ? bytes.length : idatEnd;
      else end = start + src.length;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > bytes.length) malformed('heif_extent');
      if (item.method === 1) {
        if (!idatBox || start < idatStart || end > idatEnd) malformed('heif_extent');
      } else {
        if (!mdatBox || start < mdatBox.dataStart || end > mdatBox.end) malformed('heif_extent');
      }
      const extent = { offset: 0, length: end - start };
      kept.extents.push(extent);
      (item.method === 0 ? ranges0 : ranges1).push({ start, end, extent });
    }
    keptItems.push(kept);
  }
  if (!keptItems.length) malformed('heif_empty');

  const compact = (ranges) => {
    ranges.sort((a, b) => a.start - b.start);
    const parts = [];
    let offset = 0;
    for (const r of ranges) {
      r.extent.offset = offset;
      parts.push(bytes.subarray(r.start, r.end));
      offset += r.end - r.start;
    }
    return concatBytes(parts);
  };
  const mdatPayload = compact(ranges0);
  const idatPayload = compact(ranges1);

  const buildMeta = (mdatDataStart) => {
    const children = [];
    for (const child of metaChildren) {
      if (child.type === 'iinf') {
        children.push(encodeIinf(iinf.version, iinf.flags, iinf.items.filter((it) => !dropped.has(it.id))));
      } else if (child.type === 'iref') {
        const refs = iref.refs
          .filter((r) => r.type !== 'thmb' && !dropped.has(r.from))
          .map((r) => ({ ...r, to: r.to.filter((id) => !dropped.has(id)) }))
          .filter((r) => r.to.length > 0);
        children.push(encodeIref(iref.version, iref.flags, refs));
      } else if (child.type === 'iloc') {
        const items = keptItems.map((it) => ({
          id: it.id, method: it.method, dataReferenceIndex: 0,
          extents: it.extents.map((e) => ({
            offset: it.method === 0 ? mdatDataStart + e.offset : e.offset,
            length: e.length,
          })),
        }));
        children.push(encodeIloc(items));
      } else if (child.type === 'idat') {
        if (idatPayload.length) children.push(writeBox('idat', idatPayload));
      } else if (child.type === 'pitm' || child.type === 'hdlr' || child.type === 'iprp' || child.type === 'dinf') {
        children.push(child.raw);
      }
      // Unknown meta children are dropped as metadata/unknown boxes.
    }
    return writeBox('meta', concatBytes([metaFull, ...children]));
  };

  if (!stripping) return { output: bytes, report, changed: false };
  const placeholderMeta = buildMeta(0);

  const keptTop = [];
  for (const box of top) {
    if (box.type === 'meta') keptTop.push({ type: 'meta', size: placeholderMeta.length, box });
    else if (box.type === 'mdat') keptTop.push({ type: 'mdat', size: 0, box });
    else if (box.type === 'ftyp') keptTop.push({ type: 'ftyp', size: box.size, box });
    // uuid/free/skip/wide/unknown top-level boxes are dropped from output.
  }
  if (!keptTop.some((b) => b.type === 'meta') || !keptTop.some((b) => b.type === 'mdat')) malformed('heif_structure');
  const headerSize = 8 + mdatPayload.length <= 0xffffffff ? 8 : 16;
  for (const entry of keptTop) if (entry.type === 'mdat') entry.size = headerSize + mdatPayload.length;
  let cursor = 0;
  for (const entry of keptTop) { entry.newStart = cursor; cursor += entry.size; }
  const mdatEntry = keptTop.find((b) => b.type === 'mdat');
  const newMeta = buildMeta(mdatEntry.newStart + headerSize);
  if (newMeta.length !== placeholderMeta.length) malformed('heif_meta_size');
  const parts = [];
  for (const entry of keptTop) {
    if (entry.type === 'meta') parts.push(newMeta);
    else if (entry.type === 'ftyp') parts.push(entry.box.raw);
    else {
      const head = new Uint8Array(headerSize);
      if (headerSize === 8) writeU32be(head, 0, 8 + mdatPayload.length);
      else { writeU32be(head, 0, 1); writeU64be(head, 8, 16 + mdatPayload.length); }
      head[4] = 0x6d; head[5] = 0x64; head[6] = 0x61; head[7] = 0x74;
      parts.push(head, mdatPayload);
    }
  }
  const output = concatBytes(parts);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
