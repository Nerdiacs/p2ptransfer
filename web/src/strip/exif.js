// EXIF/TIFF parser and allowlist-based rewriter.
// A null strip map means "Keep all": bytes are analyzed but returned unchanged.
// Any non-null map enables the allowlist: unclassified tags, maker notes,
// thumbnails and mixed containers are always removed because they can hide
// categories the user chose to strip.
import { addEntry, addNote } from './report.js';

const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
const MAX_ENTRIES = 256;

const T = {
  PROCESSING_SOFTWARE: 0x000b,
  IMAGE_DESCRIPTION: 0x010e,
  MAKE: 0x010f,
  MODEL: 0x0110,
  ORIENTATION: 0x0112,
  X_RESOLUTION: 0x011a,
  Y_RESOLUTION: 0x011b,
  RESOLUTION_UNIT: 0x0128,
  SOFTWARE: 0x0131,
  DATE_TIME: 0x0132,
  ARTIST: 0x013b,
  HOST_COMPUTER: 0x013c,
  YCBCR_POSITIONING: 0x0213,
  COPYRIGHT: 0x8298,
  EXIF_IFD: 0x8769,
  GPS_IFD: 0x8825,
  INTEROP_IFD: 0xa005,
  XMP: 0x02bc,
  IPTC: 0x83bb,
  PHOTOSHOP: 0x8649,
  ICC: 0x8773,
  MAKER_NOTE: 0x927c,
  USER_COMMENT: 0x9286,
  XP_TITLE: 0x9c9b,
  XP_COMMENT: 0x9c9c,
  XP_AUTHOR: 0x9c9d,
  XP_KEYWORDS: 0x9c9e,
  XP_SUBJECT: 0x9c9f,
  CAMERA_OWNER: 0xa430,
  BODY_SERIAL: 0xa431,
  LENS_MAKE: 0xa433,
  LENS_MODEL: 0xa434,
  LENS_SERIAL: 0xa435,
  IMAGE_UNIQUE_ID: 0xa420,
  DATE_TIME_ORIGINAL: 0x9003,
  DATE_TIME_DIGITIZED: 0x9004,
  OFFSET_TIME: 0x9010,
  OFFSET_TIME_ORIGINAL: 0x9011,
  OFFSET_TIME_DIGITIZED: 0x9012,
  SUB_SEC_TIME: 0x9290,
  SUB_SEC_TIME_ORIGINAL: 0x9291,
  SUB_SEC_TIME_DIGITIZED: 0x9292,
};

// Tags that describe image rendering/capture settings but do not identify a
// person or device. Kept on every allowlisted rewrite.
const TECHNICAL_IFD0 = new Set([
  0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0111, 0x0112, 0x0115, 0x0116, 0x0117, 0x011a, 0x011b,
  0x011c, 0x0128, 0x013d, 0x0142, 0x0143, 0x0144, 0x0145, 0x0153, 0x0211, 0x0212, 0x0213, 0x0214,
  0x8773, // embedded ICC profile is display data
]);
const TECHNICAL_EXIF = new Set([
  0x829a, 0x829d, 0x8822, 0x8827, 0x8830, 0x8832, 0x9000, 0x9101, 0x9102, 0x9201, 0x9202, 0x9203, 0x9204,
  0x9205, 0x9206, 0x9207, 0x9208, 0x9209, 0x920a, 0x9214, 0xa001, 0xa002, 0xa003, 0xa217, 0xa300, 0xa301,
  0xa302, 0xa401, 0xa402, 0xa403, 0xa404, 0xa405, 0xa406, 0xa407, 0xa408, 0xa409, 0xa40a, 0xa40c, 0xa432,
  0xa500,
]);
const TECHNICAL_INTEROP = new Set([0x0001, 0x0002]);

const SENSITIVE = new Map([
  [T.MAKE, ['exif.make', 'device']],
  [T.MODEL, ['exif.model', 'device']],
  [T.HOST_COMPUTER, ['exif.hostcomputer', 'device']],
  [T.LENS_MAKE, ['exif.lens', 'device']],
  [T.LENS_MODEL, ['exif.lens', 'device']],
  [T.BODY_SERIAL, ['exif.serial', 'device']],
  [T.LENS_SERIAL, ['exif.serial', 'device']],
  [T.IMAGE_UNIQUE_ID, ['exif.uniqueid', 'device']],
  [T.SOFTWARE, ['exif.software', 'software']],
  [T.PROCESSING_SOFTWARE, ['exif.software', 'software']],
  [T.DATE_TIME, ['exif.datetime', 'dates']],
  [T.DATE_TIME_ORIGINAL, ['exif.datetime', 'dates']],
  [T.DATE_TIME_DIGITIZED, ['exif.datetime', 'dates']],
  [T.OFFSET_TIME, ['exif.datetime', 'dates']],
  [T.OFFSET_TIME_ORIGINAL, ['exif.datetime', 'dates']],
  [T.OFFSET_TIME_DIGITIZED, ['exif.datetime', 'dates']],
  [T.SUB_SEC_TIME, ['exif.datetime', 'dates']],
  [T.SUB_SEC_TIME_ORIGINAL, ['exif.datetime', 'dates']],
  [T.SUB_SEC_TIME_DIGITIZED, ['exif.datetime', 'dates']],
  [T.ARTIST, ['exif.artist', 'author']],
  [T.COPYRIGHT, ['exif.copyright', 'author']],
  [T.XP_AUTHOR, ['exif.xpauthor', 'author']],
  [T.CAMERA_OWNER, ['exif.owner', 'author']],
  [T.IMAGE_DESCRIPTION, ['exif.description', 'embedded']],
  [T.USER_COMMENT, ['exif.comment', 'embedded']],
  [T.XP_TITLE, ['exif.xp', 'embedded']],
  [T.XP_COMMENT, ['exif.xp', 'embedded']],
  [T.XP_KEYWORDS, ['exif.xp', 'embedded']],
  [T.XP_SUBJECT, ['exif.xp', 'embedded']],
]);

const ALWAYS_DROP = new Map([
  [T.MAKER_NOTE, ['exif.makernote', 'embedded']],
  [T.XMP, ['xmp', 'embedded']],
  [T.IPTC, ['iptc', 'embedded']],
  [T.PHOTOSHOP, ['jpeg-iptc', 'embedded']],
]);

function malformed() {
  throw new Error('exif_malformed');
}

function readU16(b, o, le) {
  if (o < 0 || o + 2 > b.length) malformed();
  return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
}

function readU32(b, o, le) {
  if (o < 0 || o + 4 > b.length) malformed();
  return le
    ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function writeU16(b, o, v, le) {
  if (le) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; }
  else { b[o] = (v >>> 8) & 0xff; b[o + 1] = v & 0xff; }
}

function writeU32(b, o, v, le) {
  if (le) {
    b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
  } else {
    b[o] = (v >>> 24) & 0xff; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff;
  }
}

function parseIfdEntries(bytes, offset, le) {
  if (offset < 8 || offset + 2 > bytes.length) malformed();
  const count = readU16(bytes, offset, le);
  if (count > MAX_ENTRIES || offset + 2 + count * 12 + 4 > bytes.length) malformed();
  const entries = [];
  for (let i = 0; i < count; i++) {
    const pos = offset + 2 + i * 12;
    const tag = readU16(bytes, pos, le);
    const type = readU16(bytes, pos + 2, le);
    const num = readU32(bytes, pos + 4, le);
    const size = TYPE_SIZES[type];
    if (!size) malformed();
    const length = num * size;
    if (!Number.isSafeInteger(length) || length > bytes.length) malformed();
    const valuePos = pos + 8;
    let data;
    if (length <= 4) {
      data = bytes.slice(valuePos, valuePos + length);
    } else {
      const dataOffset = readU32(bytes, valuePos, le);
      if (dataOffset + length > bytes.length) malformed();
      data = bytes.slice(dataOffset, dataOffset + length);
    }
    entries.push({ tag, type, count: num, data });
  }
  const nextOffset = readU32(bytes, offset + 2 + count * 12, le);
  return { entries, nextOffset };
}

function pointerOffset(entry, le) {
  if (!entry || entry.type !== 4 || entry.count !== 1 || entry.data.length !== 4) malformed();
  return readU32(entry.data, 0, le);
}

function findOne(entries, tag) {
  const matches = entries.filter((e) => e.tag === tag);
  if (matches.length > 1) malformed();
  return matches[0] ?? null;
}

function parseTiff(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8 || bytes.length > 1024 * 1024) malformed();
  let le;
  if (bytes[0] === 0x49 && bytes[1] === 0x49) le = true;
  else if (bytes[0] === 0x4d && bytes[1] === 0x4d) le = false;
  else malformed();
  if (readU16(bytes, 2, le) !== 42) malformed();
  const ifd0Offset = readU32(bytes, 4, le);
  if (ifd0Offset < 8) malformed();
  const ifd0Full = parseIfdEntries(bytes, ifd0Offset, le);
  const ifd0 = [];
  let exifPtr = null, gpsPtr = null;
  for (const e of ifd0Full.entries) {
    if (e.tag === T.EXIF_IFD) { if (exifPtr !== null) malformed(); exifPtr = pointerOffset(e, le); }
    else if (e.tag === T.GPS_IFD) { if (gpsPtr !== null) malformed(); gpsPtr = pointerOffset(e, le); }
    else ifd0.push(e);
  }
  let exif = [], gps = null, interop = null;
  if (exifPtr !== null) {
    const parsed = parseIfdEntries(bytes, exifPtr, le);
    let interopPtr = null;
    for (const e of parsed.entries) {
      if (e.tag === T.INTEROP_IFD) { if (interopPtr !== null) malformed(); interopPtr = pointerOffset(e, le); }
      else exif.push(e);
    }
    if (interopPtr !== null) interop = parseIfdEntries(bytes, interopPtr, le).entries;
  }
  if (gpsPtr !== null) gps = parseIfdEntries(bytes, gpsPtr, le).entries;
  const hasThumbnail = ifd0Full.nextOffset !== 0;
  return { le, ifd0, exif, gps, interop, hasThumbnail };
}

function classify(tag, kind) {
  const sensitive = SENSITIVE.get(tag);
  if (sensitive) return { id: sensitive[0], category: sensitive[1], alwaysDrop: false, technical: false };
  const drop = ALWAYS_DROP.get(tag);
  if (drop) return { id: drop[0], category: drop[1], alwaysDrop: true, technical: false };
  const technicalSet = kind === 'exif' ? TECHNICAL_EXIF : kind === 'interop' ? TECHNICAL_INTEROP : TECHNICAL_IFD0;
  const isTechnical = technicalSet.has(tag);
  if (isTechnical) return { id: null, category: null, alwaysDrop: false, technical: true };
  return { id: 'exif.other', category: 'embedded', alwaysDrop: true, technical: false };
}

function actionFor(info, strip) {
  if (strip === null) return true;
  if (info.technical) return true;
  if (info.alwaysDrop) return false;
  return !strip[info.category];
}

function filterEntries(entries, kind, strip, report) {
  const kept = [];
  for (const entry of entries) {
    const info = classify(entry.tag, kind);
    const keep = actionFor(info, strip);
    if (info.id) addEntry(report, info.id, info.category, strip !== null && !keep);
    if (keep) kept.push(entry);
  }
  return kept;
}

function encodeDirectoryOffset(entries, tag, le) {
  const data = new Uint8Array(4);
  writeU32(data, 0, 0, le); // patched during layout
  return { tag, type: 4, count: 1, data, pointer: tag };
}

function buildTiff(le, groups) {
  // groups: ordered list of {key, entries}; pointer entries are added below.
  const byKey = new Map(groups.map((g) => [g.key, { ...g, entries: g.entries.slice() }]));
  if (byKey.get('ifd0').entries.length || byKey.get('exif') || byKey.get('gps')) {
    if (byKey.has('exif')) byKey.get('ifd0').entries.push(encodeDirectoryOffset([], T.EXIF_IFD, le));
    if (byKey.has('gps')) byKey.get('ifd0').entries.push(encodeDirectoryOffset([], T.GPS_IFD, le));
  }
  if (byKey.has('interop') && byKey.has('exif')) byKey.get('exif').entries.push(encodeDirectoryOffset([], T.INTEROP_IFD, le));
  for (const g of byKey.values()) g.entries.sort((a, b) => a.tag - b.tag);

  let offset = 8;
  const layout = [];
  for (const g of groups) {
    const obj = byKey.get(g.key);
    obj.offset = offset;
    layout.push(obj);
    offset += 2 + obj.entries.length * 12 + 4;
  }
  offset = (offset + 3) & ~3;
  const pointerKey = { 0x8769: 'exif', 0x8825: 'gps', 0xa005: 'interop' };
  for (const obj of layout) {
    for (const e of obj.entries) {
      if (e.pointer) continue;
      if (e.data.length > 4) {
        offset = (offset + 3) & ~3;
        e.valueOffset = offset;
        offset += e.data.length;
      }
    }
  }
  const out = new Uint8Array(offset);
  out[0] = le ? 0x49 : 0x4d;
  out[1] = le ? 0x49 : 0x4d;
  writeU16(out, 2, 42, le);
  writeU32(out, 4, layout[0].offset, le);
  for (const obj of layout) {
    writeU16(out, obj.offset, obj.entries.length, le);
    for (let i = 0; i < obj.entries.length; i++) {
      const e = obj.entries[i];
      const pos = obj.offset + 2 + i * 12;
      writeU16(out, pos, e.tag, le);
      writeU16(out, pos + 2, e.type, le);
      writeU32(out, pos + 4, e.count, le);
      if (e.pointer) {
        const target = byKey.get(pointerKey[e.tag]);
        if (!target) malformed();
        writeU32(out, pos + 8, target.offset, le);
      } else if (e.data.length <= 4) {
        out.set(e.data, pos + 8);
      } else {
        writeU32(out, pos + 8, e.valueOffset, le);
        out.set(e.data, e.valueOffset);
      }
    }
    writeU32(out, obj.offset + 2 + obj.entries.length * 12, 0, le); // no thumbnail / next IFD
  }
  return out;
}

/**
 * Process a TIFF/EXIF payload (without an "Exif\0\0" prefix).
 * @param {Uint8Array} bytes
 * @param {object|null} strip null = Keep all; otherwise {category: boolean strip}
 * @returns {{output: Uint8Array, report: object, changed: boolean}}
 */
export function processTiff(bytes, strip) {
  const report = { entries: [], notes: [] };
  const tiff = parseTiff(bytes);
  if (strip === null) {
    for (const e of tiff.ifd0) {
      const info = classify(e.tag, 'ifd0');
      if (info.id) addEntry(report, info.id, info.category, false);
    }
    for (const e of tiff.exif) {
      const info = classify(e.tag, 'exif');
      if (info.id) addEntry(report, info.id, info.category, false);
    }
    if (tiff.gps && tiff.gps.length) addEntry(report, 'exif.gps', 'location', false, tiff.gps.length);
    if (tiff.interop) {
      for (const e of tiff.interop) {
        const info = classify(e.tag, 'interop');
        if (info.id) addEntry(report, info.id, info.category, false);
      }
    }
    if (tiff.hasThumbnail) addEntry(report, 'exif.thumbnail', 'embedded', false);
    return { output: bytes, report, changed: false };
  }

  const ifd0 = filterEntries(tiff.ifd0, 'ifd0', strip, report);
  const exif = filterEntries(tiff.exif, 'exif', strip, report);
  if (tiff.interop) {
    const interop = filterEntries(tiff.interop, 'interop', strip, report);
    if (interop.length) {
      // Re-check: keep interop only if exif IFD survives.
      tiff.interop = interop;
    } else {
      tiff.interop = null;
    }
  }
  let gps = null;
  if (tiff.gps) {
    if (tiff.gps.length) addEntry(report, 'exif.gps', 'location', Boolean(strip.location), tiff.gps.length);
    if (!strip.location) gps = tiff.gps;
  }
  if (tiff.hasThumbnail) addEntry(report, 'exif.thumbnail', 'embedded', true);

  const interopKept = tiff.interop && tiff.interop.length ? tiff.interop : null;
  const groups = [{ key: 'ifd0', entries: ifd0 }];
  if (exif.length || interopKept) groups.push({ key: 'exif', entries: exif });
  if (gps) groups.push({ key: 'gps', entries: gps });
  if (interopKept) groups.push({ key: 'interop', entries: interopKept });
  const output = buildTiff(tiff.le, groups);
  if (output.length > 1024 * 1024) malformed();
  addNote(report, 'exifAllowlist');
  return { output, report, changed: true };
}

export function parseTiffForTests(bytes) {
  return parseTiff(bytes);
}
