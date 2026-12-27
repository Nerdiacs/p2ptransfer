// Independent fixture builders for additional metadata formats (test-only).
export function u16(v, le = false) { return le ? [v & 255, (v >> 8) & 255] : [(v >> 8) & 255, v & 255]; }
export function u32(v, le = false) {
  return le ? [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]
    : [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}
export function u64le(v) { return [...u32(v >>> 0, true), ...u32(Math.floor(v / 0x100000000), true)]; }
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
export function ascii(s) { return Array.from(s, (c) => c.charCodeAt(0) & 0xff); }
export function bytes(s) { return Uint8Array.from(ascii(s)); }
export function zeros(n) { return new Uint8Array(n); }
function fourccBytes(s) { return Uint8Array.from([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]); }
function ascii4(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
function pad2(arr) { return arr.length & 1 ? [...arr, 0] : arr; }

// ---------------------------------------------------------------- GIF
export function buildGif() {
  const lsd = [2, 0, 2, 0, 0x80, 0, 0]; // 2x2, global color table size 2
  const gct = [0, 0, 0, 255, 255, 255];
  const gce = [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
  const commentText = ascii('private GIF comment');
  const comment = [0x21, 0xfe, commentText.length, ...commentText, 0];
  const xmpText = ascii('<xmp>Alice Example GPS</xmp>');
  const xmp = [0x21, 0xff, 11, ...ascii('XMP DataXMP'), xmpText.length, ...xmpText, 0];
  const imageData = ascii('image-data');
  const image = [0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, imageData.length, ...imageData, 0];
  return cat(ascii('GIF89a'), lsd, gct, gce, comment, xmp, image, [0x3b]);
}

// ---------------------------------------------------------------- TIFF
function tiffEntry(tag, type, count, data) { return { tag, type, count, data: Uint8Array.from(data) }; }
function tiffAscii(tag, text) {
  const data = [...ascii(text), 0];
  return { tag, type: 2, count: data.length, data: Uint8Array.from(data) };
}
function tiffLong(tag, value) { return { tag, type: 4, count: 1, data: Uint8Array.from(u32(value, true)) }; }
function tiffShort(tag, value) { return { tag, type: 3, count: 1, data: Uint8Array.from(u16(value, true)) }; }
function tiffRational(tag, num, den) { return { tag, type: 5, count: 1, data: Uint8Array.from([...u32(num, true), ...u32(den, true)]) }; }

export function buildTiffFile() {
  const le = true;
  const enc16 = (v) => u16(v, true);
  const enc32 = (v) => u32(v, true);
  const strip = ascii('TIFF-IMAGE-PIXEL-DATA');
  const groups = [];
  const ifd0 = {
    key: 'ifd0',
    entries: [
      tiffShort(0x0100, 2), tiffShort(0x0101, 2), tiffShort(0x0102, 8),
      tiffShort(0x0103, 1), tiffShort(0x0106, 1), tiffShort(0x0112, 1),
      tiffShort(0x0115, 1), tiffShort(0x0116, 2),
      tiffLong(0x0111, 0), // strip offset patched below
      tiffLong(0x0117, strip.length),
      tiffRational(0x011a, 72, 1), tiffRational(0x011b, 72, 1), tiffShort(0x0128, 2),
      tiffAscii(0x010f, 'AcmePhone'), tiffAscii(0x0110, 'Model X'),
      tiffAscii(0x0131, 'Editor 9'), tiffAscii(0x013c, 'Alice-Laptop'),
      tiffAscii(0x0132, '2024:01:02 03:04:05'), tiffAscii(0x013b, 'Alice Example'),
      tiffAscii(0x8298, 'Copyright Alice'), tiffAscii(0xc4a5, 'PRINTIM secret'),
      { tag: 0x9c9c, type: 1, count: 24, data: Uint8Array.from([...ascii('private'), 0, ...ascii('xp'), 0, ...Array(12).fill(0)]) },
      { tag: 0x8769, type: 4, count: 1, data: Uint8Array.from(enc32(0)), pointer: 'exif' },
      { tag: 0x8825, type: 4, count: 1, data: Uint8Array.from(enc32(0)), pointer: 'gps' },
    ],
  };
  const exif = {
    key: 'exif',
    entries: [
      tiffAscii(0x9003, '2024:01:02 03:04:05'),
      tiffAscii(0x9286, 'private EXIF comment'),
      tiffAscii(0xa431, 'SN-12345'),
      { tag: 0x927c, type: 7, count: 20, data: Uint8Array.from([...ascii('MAKERNOTE-SECRET'), 0, 0, 0, 0]) },
    ],
  };
  const gps = {
    key: 'gps',
    entries: [
      { tag: 0x0000, type: 1, count: 4, data: Uint8Array.from([2, 3, 0, 0]) },
      tiffAscii(0x0001, 'N'),
      tiffRational(0x0002, 52, 1), tiffRational(0x0004, 13, 1),
    ],
  };
  groups.push(ifd0, exif, gps);
  for (const g of groups) g.entries.sort((a, b) => a.tag - b.tag);
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const values = [];
  let off = 8;
  for (const g of groups) { g.offset = off; off += 2 + g.entries.length * 12 + 4; }
  off = (off + 3) & ~3;
  for (const g of groups) {
    for (const e of g.entries) {
      if (e.pointer) continue;
      if (e.data.length > 4) {
        off = (off + 3) & ~3;
        e.valueOffset = off;
        values.push({ offset: off, data: e.data });
        off += e.data.length;
      }
    }
  }
  off = (off + 3) & ~3;
  const stripOffset = off;
  off += strip.length;
  for (const e of ifd0.entries) if (e.tag === 0x0111) e.data = Uint8Array.from(enc32(stripOffset));
  const out = new Uint8Array(off);
  out.set([0x49, 0x49, 42, 0, ...enc32(8)], 0);
  for (const g of groups) {
    out.set(enc16(g.entries.length), g.offset);
    g.entries.forEach((e, i) => {
      const pos = g.offset + 2 + i * 12;
      out.set(enc16(e.tag), pos);
      out.set(enc16(e.type), pos + 2);
      out.set(enc32(e.count), pos + 4);
      if (e.pointer) out.set(enc32(byKey.get(e.pointer).offset), pos + 8);
      else if (e.data.length <= 4) out.set(e.data, pos + 8);
      else out.set(enc32(e.valueOffset), pos + 8);
    });
    out.set(enc32(0), g.offset + 2 + g.entries.length * 12);
  }
  for (const v of values) out.set(v.data, v.offset);
  out.set(Uint8Array.from(strip), stripOffset);
  return out;
}

// ---------------------------------------------------------------- HEIF/AVIF
function box(type, payload) {
  const d = Uint8Array.from(payload || []);
  return cat(u32(8 + d.length), ascii(type), d);
}
function fullBox(type, version, flags, payload) {
  return box(type, [version, flags[0], flags[1], flags[2], ...payload]);
}
export function buildHeifIlocBomb() {
  const infe = fullBox('infe', 2, [0, 0, 0], [...u16(1), ...u16(0), ...ascii('hvc1'), ...ascii('a'), 0]);
  const iinf = fullBox('iinf', 0, [0, 0, 0], [...u16(1), ...infe]);
  // Version 1 with zero offset/length field widths and a large extent count.
  const iloc = fullBox('iloc', 1, [0, 0, 0], [
    0x00, 0x00, ...u16(1),
    ...u16(1), ...u16(0), ...u16(0), ...u16(0xffff),
  ]);
  const pitm = fullBox('pitm', 0, [0, 0, 0], u16(1));
  const meta = box('meta', [0, 0, 0, 0, ...iinf, ...iloc, ...pitm]);
  const ftyp = box('ftyp', [...ascii('heic'), ...u32(0), ...ascii('mif1')]);
  return cat(ftyp, meta);
}

export function buildHeif() {
  const itemData = [
    { id: 1, type: 'hvc1', data: bytes('PRIMARY-IMAGE-DATA') },
    { id: 2, type: 'Exif', data: bytes('ALICE-EXIF-ITEM-SECRET') },
    { id: 3, type: 'mime', contentType: 'application/rdf+xml', data: bytes('<xmp>Alice Example GPS</xmp>') },
    { id: 4, type: 'hvc1', data: bytes('THUMBNAIL-SECRET') },
  ];
  const buildMeta = (mdatDataStart) => {
    const infes = itemData.map((it) => {
      const payload = [2, 0, 0, 0, ...u16(it.id), ...u16(0), ...ascii(it.type), ...ascii('item' + it.id), 0];
      if (it.type === 'mime') payload.push(...ascii(it.contentType), 0);
      return fullBox('infe', 2, [0, 0, 0], payload.slice(4));
    });
    const iinf = fullBox('iinf', 0, [0, 0, 0], [...u16(infes.length), ...infes.flatMap((b) => Array.from(b))]);
    let dataOff = 0;
    const extents = itemData.map((it) => {
      const current = dataOff;
      dataOff += it.data.length;
      return { it, current };
    });
    const ilocEntries = extents.map(({ it, current }) => [
      ...u16(it.id), ...u16(0), ...u16(0), ...u16(1), ...u32(mdatDataStart + current), ...u32(it.data.length),
    ]).flat();
    const iloc = fullBox('iloc', 1, [0, 0, 0], [0x44, 0x00, ...u16(extents.length), ...ilocEntries]);
    const thmb = box('thmb', [...u16(4), ...u16(1), ...u16(1)]);
    const iref = fullBox('iref', 0, [0, 0, 0], Array.from(thmb));
    const pitm = fullBox('pitm', 0, [0, 0, 0], u16(1));
    const hdlr = fullBox('hdlr', 0, [0, 0, 0], [...u32(0), ...ascii('pict'), ...zeros(12), ...ascii('pict'), 0]);
    return box('meta', [0, 0, 0, 0, ...iinf, ...iloc, ...iref, ...pitm, ...hdlr]);
  };
  const ftyp = box('ftyp', [...ascii('heic'), ...u32(0), ...ascii('mif1'), ...ascii('heic')]);
  const placeholder = buildMeta(0);
  const mdatDataStart = ftyp.length + placeholder.length + 8;
  const meta = buildMeta(mdatDataStart);
  const mdatPayload = cat(...itemData.map((it) => it.data));
  return cat(ftyp, meta, box('mdat', mdatPayload));
}

// ---------------------------------------------------------------- MP3
function synchsafe(n) { return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]; }
export function buildMp3() {
  const frame = (id, data) => cat(ascii(id), u32(data.length), data);
  const frames = [
    frame('TIT2', [0, ...ascii('Secret title')]),
    frame('TPE1', [0, ...ascii('Alice Example')]),
    frame('TDRC', [0, ...ascii('2024-01-02')]),
    frame('TENC', [0, ...ascii('Editor 9')]),
    frame('COMM', [0, ...ascii('eng'), ...ascii('desc'), 0, ...ascii('private comment')]),
    frame('APIC', [0, ...ascii('image/jpeg'), 0, 3, ...ascii('cover'), 0, 1, 2, 3]),
    frame('PRIV', [...ascii('owner'), 0, ...ascii('private-private')]),
  ];
  const tagBody = cat(...frames);
  const id3 = cat(ascii('ID3'), [3, 0, 0], synchsafe(tagBody.length), tagBody);
  const audio = cat([0xff, 0xfb, 0x90, 0x64], ascii('AUDIO-FRAME-DATA'), zeros(16));
  const apeValue = ascii('private ape comment');
  const apeItem = cat(u32(apeValue.length, true), u32(0, true), ascii('Comment'), 0, apeValue);
  const apeItems = cat(apeItem);
  const apeFlagsHeader = 0x80000000 | 0x20000000;
  const apeHeader = cat(ascii('APETAGEX'), u32(2000, true), u32(apeItems.length + 32, true), u32(1, true), u32(apeFlagsHeader, true), zeros(8));
  const apeFooter = cat(ascii('APETAGEX'), u32(2000, true), u32(apeItems.length + 32, true), u32(1, true), u32(0x80000000, true), zeros(8));
  const id3v1 = new Uint8Array(128);
  id3v1.set(ascii('TAG'), 0);
  id3v1.set(ascii('Secret title'), 3);
  id3v1.set(ascii('Alice Example'), 33);
  id3v1.set(ascii('Secret Album'), 63);
  id3v1.set(ascii('2024'), 93);
  id3v1.set(ascii('private ID3v1 comment'), 97);
  id3v1[127] = 17;
  return cat(id3, audio, apeHeader, apeItems, apeFooter, id3v1);
}

// ---------------------------------------------------------------- WAV
export function riffChunk(id, data, le = true, pad = true) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const p = pad && (d.length & 1) ? [0] : [];
  return cat(ascii(id), u32(d.length, le), d, p);
}
export function buildWav() {
  const fmt = Array.from(riffChunk('fmt ', [...u16(1, true), ...u16(2, true), ...u32(44100, true), ...u32(176400, true), ...u16(4, true), ...u16(16, true)]));
  const infoBody = cat(...[
    riffChunk('INAM', ascii('Secret title')),
    riffChunk('IART', ascii('Alice Example')),
    riffChunk('ISFT', ascii('Editor 9')),
    riffChunk('ICRD', ascii('2024:01:02')),
    riffChunk('ICMT', ascii('private comment')),
  ]);
  const listInfo = riffChunk('LIST', cat(ascii('INFO'), infoBody));
  const bext = new Uint8Array(602 + ascii('Alice broadcast history').length);
  for (let i = 0; i < bext.length; i++) bext[i] = 0;
  bext.set(ascii('Alice Broadcast Description'), 0);
  bext.set(ascii('Alice Originator'), 256);
  bext.set(ascii('20240102'), 320);
  bext.set(ascii('030405'), 330);
  bext.set(ascii('Alice broadcast history'), 602);
  const audible = riffChunk('bext', bext);
  const ixml = riffChunk('iXML', ascii('<BWFXML><NOTE>Alice Location</NOTE></BWFXML>'));
  const id3 = riffChunk('id3 ', ascii('ID3 SECRET'));
  const junk = riffChunk('JUNK', zeros(8));
  const data = riffChunk('data', cat(ascii('WAV-AUDIO-DATA'), zeros(8)));
  const body = cat(fmt, listInfo, audible, ixml, id3, junk, data);
  return cat(ascii('RIFF'), u32(4 + body.length, true), ascii('WAVE'), body);
}

// ---------------------------------------------------------------- AIFF
export function aiffChunk(id, data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  return cat(ascii(id), u32(d.length), d, d.length & 1 ? [0] : []);
}
export function buildAiff() {
  const comm = Uint8Array.from([...u16(2), ...u32(4), ...u16(16), 0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
  const ssnd = cat(u32(0), u32(0), ascii('AIFF-AUDIO-DATA'));
  const comt = cat(u16(1), u32(0), u16(0), u16(ascii('private comment').length), ascii('private comment'));
  const body = cat(
    aiffChunk('COMM', comm), aiffChunk('SSND', ssnd),
    aiffChunk('NAME', ascii('Secret title')), aiffChunk('AUTH', ascii('Alice Example')),
    aiffChunk('ANNO', ascii('private annotation')), aiffChunk('COMT', comt),
    aiffChunk('ID3 ', ascii('ID3 SECRET')), aiffChunk('XMP ', ascii('<xmp>Alice</xmp>')),
  );
  return cat(ascii('FORM'), u32(4 + body.length), ascii('AIFF'), body);
}

// ---------------------------------------------------------------- FLAC
function flacBlock(type, data, last = false) {
  return cat([(last ? 0x80 : 0) | type, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255], data);
}
export function buildFlac() {
  const streaminfo = new Uint8Array(34);
  const vendor = ascii('Editor 9');
  const comments = ['ARTIST=Alice Example', 'COMMENT=private comment', 'DATE=2024-01-02', 'ENCODER=Editor 9', 'METADATA_BLOCK_PICTURE=AAAA'];
  const vc = cat(u32(vendor.length, true), vendor, u32(comments.length, true), ...comments.map((c) => cat(u32(ascii(c).length, true), ascii(c))));
  const pic = cat(
    u32(3), ...u32(ascii('image/jpeg').length), ascii('image/jpeg'), ...u32(ascii('cover').length), ascii('cover'),
    ...u32(4), ...u32(4), ...u32(24), ...u32(0), ...u32(ascii('PICTURE-DATA').length), ascii('PICTURE-DATA'),
  );
  const seek = new Uint8Array(18);
  return cat(ascii('fLaC'), flacBlock(0, streaminfo), flacBlock(4, vc), flacBlock(6, pic), flacBlock(3, seek, true), ascii('FLAC-AUDIO-FRAMES'));
}

// ---------------------------------------------------------------- OGG
const OGG_CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();
function oggCrc(bytes) {
  let crc = 0;
  for (const b of bytes) crc = ((crc << 8) ^ OGG_CRC[((crc >>> 24) ^ b) & 255]) >>> 0;
  return crc >>> 0;
}
function oggPage(serial, seq, headerType, granule, packets) {
  const lacing = [];
  const body = [];
  for (const p of packets) {
    let pos = 0;
    while (p.length - pos >= 255) { lacing.push(255); for (let i = 0; i < 255; i++) body.push(p[pos++]); }
    lacing.push(p.length - pos);
    for (; pos < p.length; pos++) body.push(p[pos]);
  }
  if (lacing.length > 255) throw new Error('fixture page too large');
  const head = [0x4f, 0x67, 0x67, 0x53, 0, headerType, ...u64le(granule), ...u32(serial, true), ...u32(seq, true), 0, 0, 0, 0, lacing.length, ...lacing];
  const page = Uint8Array.from([...head, ...body]);
  const crc = oggCrc(page);
  page.set(u32(crc, true), 22);
  return page;
}
function oggVorbisComment(vendor, comments) {
  return cat([0x03], ascii('vorbis'), u32(vendor.length, true), ascii(vendor), u32(comments.length, true),
    ...comments.map((c) => cat(u32(ascii(c).length, true), ascii(c))), [1]);
}
export function buildOggVorbis() {
  const serial = 0x12345678;
  const p0 = cat([0x01], ascii('vorbis'), zeros(23));
  const p1 = oggVorbisComment('Editor 9', ['ARTIST=Alice Example', 'COMMENT=private comment', 'DATE=2024-01-02', 'METADATA_BLOCK_PICTURE=AAAA']);
  const p2 = cat([0x05], ascii('vorbis'), zeros(12));
  const audio = [1, 2, 3, 4, 5, 6];
  return cat(
    oggPage(serial, 0, 0x02, 0, [p0]),
    oggPage(serial, 1, 0x00, 0, [p1, p2]),
    oggPage(serial, 2, 0x00, 44100, [audio]),
  );
}
export function buildOggOpus() {
  const serial = 0x22345678;
  const p0 = cat(ascii('OpusHead'), zeros(11));
  const comment = (c) => cat(u32(c.length, true), ascii(c));
  const tags = cat(ascii('OpusTags'), u32(8, true), ascii('Editor 9'), u32(2, true),
    comment('ARTIST=Alice Ex'), comment('COMMENT=private og'));
  const audio = [7, 8, 9];
  return cat(
    oggPage(serial, 0, 0x02, 0, [p0]),
    oggPage(serial, 1, 0x00, 0, [tags]),
    oggPage(serial, 2, 0x00, 48000, [audio]),
  );
}
export function buildOggTheora() {
  const serial = 0x42345678;
  const p0 = cat([0x80], ascii('theora'), zeros(30));
  const vendor = ascii('Editor 9');
  const comments = ['ARTIST=Alice Example', 'COMMENT=private theora'];
  const p1 = cat([0x81], ascii('theora'), u32(vendor.length, true), vendor, u32(comments.length, true),
    ...comments.map((c) => cat(u32(ascii(c).length, true), ascii(c))));
  const p2 = cat([0x82], ascii('theora'), zeros(20));
  const audio = [9, 9, 9];
  return cat(
    oggPage(serial, 0, 0x02, 0, [p0]),
    oggPage(serial, 1, 0x00, 0, [p1, p2]),
    oggPage(serial, 2, 0x00, 512, [audio]),
  );
}
export function buildOggFlac() {
  const serial = 0x32345678;
  const streaminfo = flacBlock(0, new Uint8Array(34), false);
  const p0 = cat([0x7f], ascii('FLAC'), [1, 0], u16(2), ascii('fLaC'), streaminfo);
  const vendor = ascii('Editor 9');
  const comments = ['ARTIST=Alice Example', 'COMMENT=private'];
  const vc = cat(u32(vendor.length, true), vendor, u32(comments.length, true), ...comments.map((c) => cat(u32(c.length, true), ascii(c))));
  const p1 = flacBlock(4, vc, false);
  const audio = [4, 4, 5, 5];
  return cat(
    oggPage(serial, 0, 0x02, 0, [p0]),
    oggPage(serial, 1, 0x00, 0, [p1]),
    oggPage(serial, 2, 0x00, 1000, [audio]),
  );
}

// ---------------------------------------------------------------- MP4/M4A
function mp4Box(type, payload) {
  const d = payload instanceof Uint8Array ? payload : Uint8Array.from(payload || []);
  return cat(u32(8 + d.length), ascii(type), d);
}
function mp4Full(type, version, payload) {
  return mp4Box(type, [version, 0, 0, 0, ...payload]);
}
export function buildMp4() {
  const ftyp = mp4Box('ftyp', [...ascii('M4A '), ...u32(0), ...ascii('isom'), ...ascii('M4A ')]);
  const mvhd = mp4Full('mvhd', 0, [...u32(3600000000), ...u32(3600000100), ...u32(1000), ...u32(5000), ...zeros(80)]);
  const tkhd = mp4Full('tkhd', 0, [...u32(3600000000), ...u32(3600000100), ...u32(0), ...u32(0), ...zeros(60)]);
  const mdhd = mp4Full('mdhd', 0, [...u32(3600000000), ...u32(3600000100), ...u32(1000), ...u32(5000), ...zeros(12)]);
  const hdlr = mp4Full('hdlr', 0, [...u32(0), ...ascii('soun'), ...zeros(12), ...ascii('Sound'), 0]);
  const stco = mp4Full('stco', 0, [...u32(1), ...u32(0)]); // placeholder offset patched below
  const stbl = mp4Box('stbl', [...stco]);
  const minf = mp4Box('minf', [...mp4Box('smhd', [0, 0, 0, 0, ...zeros(4)]), ...stbl]);
  const mdia = mp4Box('mdia', [...mdhd, ...hdlr, ...minf]);
  const trak = mp4Box('trak', [...tkhd, ...mdia]);
  const udta = mp4Box('udta', [
    ...mp4Box('\u00a9nam', [...ascii('data'), ...u32(1), ...u32(0), ...ascii('Secret title')]),
    ...mp4Box('\u00a9ART', [...ascii('data'), ...u32(1), ...u32(0), ...ascii('Alice Example')]),
    ...mp4Box('\u00a9day', [...ascii('data'), ...u32(1), ...u32(0), ...ascii('2024')]),
  ]);
  const ilst = mp4Box('ilst', [...mp4Box('\u00a9cmt', [...ascii('data'), ...u32(1), ...u32(0), ...ascii('private')])]);
  const meta = mp4Full('meta', 0, [...hdlr, ...ilst]);
  const moov = mp4Box('moov', [...mvhd, ...trak, ...udta, ...meta]);
  const xmpUuid = 'be7acfcb97a942e89c71999491e3afac';
  const uuid = mp4Box('uuid', [...hex(xmpUuid), ...ascii('<xmp>Alice GPS</xmp>')]);
  const audio = ascii('MP4-AUDIO-DATA');
  const mdatDataStart = ftyp.length + moov.length + uuid.length + 8;
  // Patch the stco entry inside moov.
  const moovBytes = moov.slice();
  const stcoIndex = findAscii(moovBytes, 'stco');
  const entryPos = stcoIndex + 4 + 4 + 4;
  moovBytes.set(u32(mdatDataStart), entryPos);
  return cat(ftyp, moovBytes, uuid, mp4Box('mdat', audio));
}
function hex(s) { const out = []; for (let i = 0; i < s.length; i += 2) out.push(parseInt(s.slice(i, i + 2), 16)); return out; }
function findAscii(b, s) {
  outer: for (let i = 0; i <= b.length - s.length; i++) {
    for (let j = 0; j < s.length; j++) if (b[i + j] !== s.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

// ---------------------------------------------------------------- Matroska/WebM
function ebmlVintSize(n) {
  let len = 1;
  while (len < 8 && BigInt(n) >= (1n << BigInt(7 * len)) - 1n) len += 1;
  const out = new Uint8Array(len);
  let x = BigInt(n);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  out[0] |= 1 << (8 - len);
  return out;
}
function ebmlId(id) {
  const hexStr = id.toString(16).padStart(2, '0');
  return Uint8Array.from(hexStr.length % 2 ? hex(hexStr.padStart(hexStr.length + 1, '0')) : hex(hexStr));
}
function ebml(id, payload) {
  const d = payload instanceof Uint8Array ? payload : Uint8Array.from(payload || []);
  return cat(ebmlId(id), ebmlVintSize(d.length), d);
}
export function buildMkv() {
  const header = ebml(0x1a45dfa3, cat(ebml(0x4282, ascii('matroska'))));
  const info = ebml(0x1549a966, cat(
    ebml(0x2ad7b1, [0x0f, 0x42, 0x40]),
    ebml(0x7ba9, ascii('Secret title')),
    ebml(0x4461, [0, 0, 0, 0, 0, 0, 0, 1]),
    ebml(0x4d80, ascii('Editor 9')),
    ebml(0x5741, ascii('Alice Writer')),
    ebml(0x73a4, zeros(16)),
  ));
  const track = ebml(0xae, cat(
    ebml(0xd7, [1]), ebml(0x73c5, [1, 2, 3, 4]), ebml(0x83, [2]),
    ebml(0x536e, ascii('Alice microphone')),
    ebml(0x86, ascii('A_OPUS')),
  ));
  const tracks = ebml(0x1654ae6b, track);
  const tags = ebml(0x1254c367, ebml(0x7373, ebml(0x67c8, cat(
    ebml(0x45a3, ascii('ARTIST')), ebml(0x4487, ascii('Alice Example')),
  ))));
  const attachments = ebml(0x1941a469, zeros(4));
  const chapters = ebml(0x1043a770, zeros(4));
  const cluster = ebml(0x1f43b675, ascii('CLUSTER-SECRET-MEDIA-DATA'));
  const cues = ebml(0x1c53bb6b, zeros(4));
  const segment = ebml(0x18538067, cat(info, tracks, tags, attachments, chapters, cluster, cues));
  return cat(header, segment);
}

// ---------------------------------------------------------------- AVI
function aviList(type, children) {
  return riffChunk('LIST', cat(ascii(type), ...children), true, true);
}
export function buildAvi() {
  const avih = riffChunk('avih', zeros(56));
  const strh = riffChunk('strh', zeros(56));
  const strf = riffChunk('strf', zeros(40));
  const strn = riffChunk('strn', ascii('Alice camera stream'));
  const hdrl = aviList('hdrl', [avih, aviList('strl', [strh, strf, strn])]);
  const movi = aviList('movi', [riffChunk('00dc', ascii('AVI-VIDEO-FRAME-DATA'))]);
  const idx1 = riffChunk('idx1', zeros(16));
  const info = aviList('INFO', [
    riffChunk('INAM', ascii('Secret title')), riffChunk('IART', ascii('Alice Example')),
    riffChunk('ISFT', ascii('Editor 9')), riffChunk('ICRD', ascii('2024:01:02')),
  ]);
  const idit = riffChunk('IDIT', ascii('2024-01-02 03:04:05'));
  const body = cat(hdrl, movi, idx1, info, idit);
  return cat(ascii('RIFF'), u32(4 + body.length, true), ascii('AVI '), body);
}
