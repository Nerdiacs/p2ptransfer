// Independent fixture builders used only by tests.
export function u16(v, le = false) { return le ? [v & 255, (v >> 8) & 255] : [(v >> 8) & 255, v & 255]; }
export function u32(v, le = false) {
  return le ? [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255] : [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}
export function cat(...parts) {
  const out = [];
  const add = (p) => {
    if (p instanceof Uint8Array) for (const b of p) out.push(b);
    else if (Array.isArray(p)) for (const q of p) add(q);
    else out.push(p);
  };
  for (const p of parts) add(p);
  return Uint8Array.from(out);
}
export function ascii(s) { return Array.from(s, (c) => c.charCodeAt(0)); }

export function asciiEntry(tag, value, le) {
  const data = [...ascii(value), 0];
  return { tag, type: 2, count: data.length, data };
}
export function shortEntry(tag, value, le) { return { tag, type: 3, count: 1, data: u16(value, le) }; }
export function longEntry(tag, value, le) { return { tag, type: 4, count: 1, data: u32(value, le) }; }
export function rationalEntry(tag, num, den, le) {
  return { tag, type: 5, count: 1, data: [...u32(num, le), ...u32(den, le)] };
}
export function bytesEntry(tag, type, data, count = data.length) { return { tag, type, count, data }; }

// Builds a valid TIFF with optional Exif/GPS/Interop sub-IFDs using the same
// layout algorithm as a standards-compliant encoder (independent implementation).
export function buildTiff({ le = true, ifd0 = [], exif = null, gps = null, interop = null, thumbnail = false } = {}) {
  const enc16 = (v) => u16(v, le), enc32 = (v) => u32(v, le);
  const groups = [];
  const g0 = { key: 'ifd0', entries: ifd0.map((e) => ({ ...e, data: Uint8Array.from(e.data) })) };
  groups.push(g0);
  let ge = null, gg = null, gi = null;
  if (exif) { ge = { key: 'exif', entries: exif.map((e) => ({ ...e, data: Uint8Array.from(e.data) })) }; groups.push(ge); g0.entries.push({ tag: 0x8769, type: 4, count: 1, data: Uint8Array.from(enc32(0)), pointer: 'exif' }); }
  if (gps) { gg = { key: 'gps', entries: gps.map((e) => ({ ...e, data: Uint8Array.from(e.data) })) }; groups.push(gg); g0.entries.push({ tag: 0x8825, type: 4, count: 1, data: Uint8Array.from(enc32(0)), pointer: 'gps' }); }
  if (interop && ge) { gi = { key: 'interop', entries: interop.map((e) => ({ ...e, data: Uint8Array.from(e.data) })) }; groups.push(gi); ge.entries.push({ tag: 0xA005, type: 4, count: 1, data: Uint8Array.from(enc32(0)), pointer: 'interop' }); }
  const byKey = new Map(groups.map((g) => [g.key, g]));
  for (const g of groups) g.entries.sort((a, b) => a.tag - b.tag);
  let off = 8;
  for (const g of groups) { g.offset = off; off += 2 + g.entries.length * 12 + 4; }
  off = (off + 3) & ~3;
  for (const g of groups) {
    for (const e of g.entries) {
      if (e.pointer) continue;
      if (e.data.length > 4) { off = (off + 3) & ~3; e.valueOffset = off; off += e.data.length; }
    }
  }
  const thumbOffset = off;
  const thumbData = [0xff, 0xd8, 0xff, 0xd9];
  if (thumbnail) off += thumbData.length;
  const out = new Uint8Array(off);
  out.set([le ? 0x49 : 0x4d, le ? 0x49 : 0x4d], 0);
  out.set(enc16(42), 2);
  out.set(enc32(groups[0].offset), 4);
  for (const g of groups) {
    out.set(enc16(g.entries.length), g.offset);
    g.entries.forEach((e, i) => {
      const pos = g.offset + 2 + i * 12;
      out.set(enc16(e.tag), pos);
      out.set(enc16(e.type), pos + 2);
      out.set(enc32(e.count), pos + 4);
      if (e.pointer) out.set(enc32(byKey.get(e.pointer).offset), pos + 8);
      else if (e.data.length <= 4) out.set(e.data, pos + 8);
      else { out.set(enc32(e.valueOffset), pos + 8); out.set(e.data, e.valueOffset); }
    });
    const nextPos = g.offset + 2 + g.entries.length * 12;
    out.set(enc32(g.key === 'ifd0' && thumbnail ? thumbOffset : 0), nextPos);
  }
  if (thumbnail) out.set(thumbData, thumbOffset);
  return out;
}

export function sampleExif(le = true) {
  return buildTiff({
    le,
    ifd0: [
      shortEntry(0x0112, 1, le),       // Orientation (technical)
      asciiEntry(0x010F, 'AcmePhone', le), // Make
      asciiEntry(0x0110, 'Model X', le),   // Model
      asciiEntry(0x0131, 'Editor 9', le),  // Software
      asciiEntry(0x0132, '2024:01:02 03:04:05', le), // DateTime
      asciiEntry(0x013B, 'Alice Example', le), // Artist
      bytesEntry(0xFEEE, 7, ascii('secret-unknown'), 14),
    ],
    exif: [
      bytesEntry(0x9000, 7, ascii('0232'), 4), // ExifVersion technical
      asciiEntry(0x9003, '2024:01:02 03:04:05', le), // DateTimeOriginal
      bytesEntry(0x927C, 7, ascii('MAKERNOTE-GPS-SECRET'), 20), // MakerNote
      asciiEntry(0x9286, 'a private comment', le), // UserComment
      asciiEntry(0xA431, 'SN-12345', le), // BodySerialNumber
    ],
    gps: [
      bytesEntry(0x0000, 1, [2, 3, 0, 0], 4),
      asciiEntry(0x0001, 'N', le),
      rationalEntry(0x0002, 52, 1, le),
      rationalEntry(0x0004, 13, 1, le),
    ],
    interop: [asciiEntry(0x0001, 'R98', le), asciiEntry(0x0002, '0100', le)],
    thumbnail: true,
  });
}

export function jpegSegment(marker, payload) {
  const p = Uint8Array.from(payload);
  return cat([0xff, marker], u16(p.length + 2), p);
}
export function buildJpeg({ tiff = sampleExif(true), extra = true } = {}) {
  const parts = [
    [0xff, 0xd8],
    jpegSegment(0xE0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    jpegSegment(0xE1, [...ascii('Exif\0\0'), ...tiff]),
  ];
  if (extra) {
    parts.push(jpegSegment(0xE1, [...ascii('http://ns.adobe.com/xap/1.0/\0'), ...ascii('<x:xmpmeta>GPS 52.1,13.1 Alice</x:xmpmeta>')]));
    parts.push(jpegSegment(0xED, [...ascii('Photoshop 3.0\0'), ...ascii('8BIM IPTC Alice')]));
    parts.push(jpegSegment(0xE2, [...ascii('ICC_PROFILE\0'), 1, 1, ...ascii('fake-icc-data')]));
    parts.push(jpegSegment(0xFE, ascii('private comment')));
  }
  parts.push(jpegSegment(0xDB, [0, ...new Array(64).fill(1)]));
  parts.push(jpegSegment(0xC0, [8, 0, 16, 0, 16, 1, 1, 0x11, 0]));
  parts.push(jpegSegment(0xDA, [1, 1, 0, 0, 63, 0]));
  // Entropy with a stuffed 0xFF00 and a restart marker.
  parts.push(cat([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]));
  parts.push([0xff, 0xd9]);
  return cat(parts);
}

// PNG helpers.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function pngChunk(type, data) {
  const d = Uint8Array.from(data);
  const tb = ascii(type);
  return cat(u32(d.length), tb, d, u32(crc32(Uint8Array.from([...tb, ...d]))));
}
export function buildPng({ tiff = sampleExif(true), extra = true, criticalUnknown = false } = {}) {
  const ihdr = [0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0];
  const parts = [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pngChunk('IHDR', ihdr)];
  if (extra) {
    parts.push(pngChunk('tEXt', [...ascii('Author\0Alice Example')]));
    parts.push(pngChunk('tEXt', [...ascii('Software\0Editor 9')]));
    parts.push(pngChunk('zTXt', [...ascii('Comment\0'), 0, 0, 1, 2, 3]));
    parts.push(pngChunk('tEXt', [...ascii('Location\0Berlin')]));
    parts.push(pngChunk('tIME', [0x07, 0xe8, 1, 2, 3, 4, 5]));
    parts.push(pngChunk('eXIf', tiff));
    parts.push(pngChunk('iTXt', [...ascii('XML:com.adobe.xmp\0'), 0, 0, 0, 0, 0, ...ascii('<xmp>Alice GPS</xmp>')]));
    parts.push(pngChunk('prVt', ascii('private metadata')));
  }
  if (criticalUnknown) parts.push(pngChunk('CrIT', [1, 2, 3]));
  parts.push(pngChunk('IDAT', [0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
  parts.push(pngChunk('IEND', []));
  return cat(parts);
}

// WebP helpers.
export function webpChunk(id, data) {
  const d = Uint8Array.from(data);
  return cat(ascii(id), u32(d.length, true), d, d.length & 1 ? [0] : []);
}
export function buildWebp({ tiff = sampleExif(true), extra = true, withVp8x = true } = {}) {
  const chunks = [];
  const flags = 0x08 | 0x04 | 0x10; // EXIF + XMP + alpha
  if (withVp8x) chunks.push(webpChunk('VP8X', [flags, 0, 0, 0, 0, 0, 0, 15, 0, 0]));
  chunks.push(webpChunk('ICCP', ascii('fake-icc')));
  chunks.push(webpChunk('VP8 ', [1, 2, 3, 4, 5, 6, 7, 8]));
  if (extra) {
    chunks.push(webpChunk('EXIF', [...ascii('Exif\0\0'), ...tiff]));
    chunks.push(webpChunk('XMP ', ascii('<xmp>Alice GPS</xmp>')));
    chunks.push(webpChunk('prVt', ascii('private')));
  }
  const body = chunks.flatMap((c) => Array.from(c));
  return cat(ascii('RIFF'), u32(body.length + 4, true), ascii('WEBP'), body);
}
