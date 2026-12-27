// MPEG audio (MP3) metadata sanitizer. Removes ID3v2/ID3v1/APEv2/Lyrics3
// containers and copies the MPEG audio frames byte-for-byte.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import { slice, startsWithAscii, u32le, decodeLatin1 } from './util.js';

function malformed(code = 'mp3_malformed') {
  throw new Error(code);
}

function synchsafe(b, o) {
  if (o + 4 > b.length) malformed();
  for (let i = 0; i < 4; i++) if (b[o + i] & 0x80) malformed();
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function isMpegFrame(b, o) {
  if (o + 4 > b.length) return false;
  if (b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return false;
  const version = (b[o + 1] >> 3) & 0x03;
  const layer = (b[o + 1] >> 1) & 0x03;
  const bitrate = (b[o + 2] >> 4) & 0x0f;
  const rate = (b[o + 2] >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrate !== 0x0f && rate !== 0x03;
}

const FRAME_KEYS = {
  TPE1: 'artist', TPE2: 'albumartist', TPE3: 'artist', TPE4: 'artist', TCOM: 'composer',
  TCOP: 'copyright', TIT2: 'title', TALB: 'album', TCON: 'genre', COMM: 'comment',
  USLT: 'lyrics', APIC: 'picture', TDRC: 'date', TYER: 'date', TDAT: 'date', TIME: 'date',
  TDOR: 'originaldate', TDRL: 'date', TDTG: 'taggingtime', TENC: 'encodedby',
  TSSE: 'software', TXXX: 'other', WXXX: 'other', PRIV: 'other', GEOB: 'other',
  UFID: 'other', TRCK: 'track', TPOS: 'disc', TPUB: 'publisher', TCMP: 'genre',
  TBPM: 'other', TKEY: 'other', TLAN: 'other', TMED: 'other', TPEE: 'other',
  TSRC: 'isrc', TIT1: 'other', TIT3: 'other', TSST: 'other',
};

function parseId3v2Frames(bytes, start, size, version, report, strip) {
  let pos = start;
  const end = start + size;
  if (end > bytes.length) malformed();
  let frames = 0;
  while (pos + 6 <= end && frames < 512) {
    if (bytes[pos] === 0) break; // padding
    let id, frameSize, headerSize;
    if (version === 2) {
      if (pos + 6 > end) break;
      id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2]);
      frameSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      headerSize = 6;
    } else {
      if (pos + 10 > end) break;
      id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      frameSize = version === 4 ? synchsafe(bytes, pos + 4) : (((bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7]) >>> 0);
      headerSize = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || frameSize <= 0 || pos + headerSize + frameSize > end) break;
    const data = bytes.subarray(pos + headerSize, pos + headerSize + frameSize);
    frames += 1;
    if (version === 2) {
      const map = { TP1: 'artist', TP2: 'albumartist', TCM: 'composer', TCR: 'copyright', TT2: 'title', TAL: 'album', TCO: 'genre', COM: 'comment', ULT: 'lyrics', PIC: 'picture', TYE: 'date', TDY: 'date', TIM: 'date', TEN: 'encodedby', TSS: 'software', TXX: 'other', WXX: 'other', TRK: 'track', TPA: 'disc', TP3: 'artist', TP4: 'artist' };
      reportTag(report, map[id] || 'other', strip);
    } else {
      reportTag(report, FRAME_KEYS[id] || 'other', strip);
    }
    pos += headerSize + frameSize;
  }
  return frames;
}

function parseId3v2(bytes, start, report, strip, stats) {
  let pos = start;
  let count = 0;
  while (pos + 10 <= bytes.length && String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2]) === 'ID3') {
    const version = bytes[pos + 3];
    if (version < 2 || version > 4 || bytes[pos + 4] === 0xff) malformed();
    const flags = bytes[pos + 5];
    const size = synchsafe(bytes, pos + 6);
    const footer = version === 4 && (flags & 0x10) ? 10 : 0;
    const total = 10 + size + footer;
    if (pos + total > bytes.length) malformed();
    parseId3v2Frames(bytes, pos + 10, size, version, report, strip);
    pos += total;
    count += 1;
    if (count > 4) malformed();
  }
  if (count) {
    stats.removed = true;
    addEntry(report, 'tag.id3v2', 'embedded', strip, count);
  }
  return pos;
}

function parseApeItems(bytes, start, end, report, strip) {
  let pos = start;
  let items = 0;
  while (pos + 8 <= end && items < 1024) {
    const size = u32le(bytes, pos);
    if (size === 0 || pos + 8 + size > end) break;
    let keyEnd = pos + 8;
    while (keyEnd < pos + 8 + size && bytes[keyEnd] !== 0) keyEnd += 1;
    const key = decodeLatin1(bytes.subarray(pos + 8, Math.min(keyEnd, pos + 8 + size)));
    reportTag(report, key || 'other', strip);
    pos += 8 + size;
    items += 1;
  }
  return items;
}

function parseApeLeading(bytes, start, report, strip, stats) {
  if (!startsWithAscii(bytes.subarray(start), 'APETAGEX')) return start;
  if (start + 32 > bytes.length) malformed();
  const version = u32le(bytes, start + 8);
  const tagSize = u32le(bytes, start + 12);
  const flags = u32le(bytes, start + 20);
  if (version !== 2000 || tagSize < 32 || tagSize > bytes.length || !(flags & 0x20000000)) malformed();
  const end = start + 32 + tagSize;
  if (end > bytes.length) malformed();
  // Bit 30 (0x40000000) means the tag contains no footer.
  const itemsEnd = (flags & 0x40000000) ? end : end - 32;
  parseApeItems(bytes, start + 32, Math.max(start + 32, itemsEnd), report, strip);
  addEntry(report, 'tag.ape', 'embedded', strip);
  stats.removed = true;
  return end;
}

function parseId3v1(bytes, end, report, strip, stats) {
  let changed = false;
  // ID3v1.1 extended tag (TAG+) is 227 bytes immediately before ID3v1.
  if (end >= 128 && startsWithAscii(bytes.subarray(end - 128), 'TAG')) {
    const tag = bytes.subarray(end - 128, end);
    const fields = [[3, 30, 'title'], [33, 30, 'artist'], [63, 30, 'album'], [93, 4, 'date'], [97, 30, 'comment']];
    for (const [off, len, key] of fields) {
      const value = tag.subarray(off, off + len);
      if (value.some((b) => b !== 0 && b !== 0x20)) reportTag(report, key, strip);
    }
    end -= 128;
    changed = true;
    if (end >= 227 && startsWithAscii(bytes.subarray(end - 227), 'TAG')) {
      end -= 227;
      addEntry(report, 'tag.id3v1ext', 'embedded', strip);
    }
    addEntry(report, 'tag.id3v1', 'embedded', strip);
    stats.removed = true;
  }
  return { end, changed };
}

function parseLyrics3(bytes, end, report, strip, stats) {
  if (end < 20) return end;
  const tail = bytes.subarray(end - 15, end);
  if (!startsWithAscii(tail, 'LYRICS200')) return end;
  const digits = decodeLatin1(tail.subarray(0, 6));
  if (!/^[0-9]{6}$/.test(digits)) malformed();
  const size = Number(digits);
  let start = end - 15 - size;
  if (start >= 0 && startsWithAscii(bytes.subarray(start), 'LYRICSBEGIN')) {
    addEntry(report, 'tag.lyrics3', 'embedded', strip);
    stats.removed = true;
    return start;
  }
  start = end - 9 - size;
  if (start >= 0 && startsWithAscii(bytes.subarray(start), 'LYRICSBEGIN')) {
    addEntry(report, 'tag.lyrics3', 'embedded', strip);
    stats.removed = true;
    return start;
  }
  malformed();
}

function parseApeTrailing(bytes, end, report, strip, stats) {
  if (end < 32) return end;
  if (String.fromCharCode(bytes[end - 32], bytes[end - 31], bytes[end - 30], bytes[end - 29], bytes[end - 28], bytes[end - 27], bytes[end - 26], bytes[end - 25]) !== 'APETAGEX') return end;
  const footer = end - 32;
  const version = u32le(bytes, footer + 8);
  const tagSize = u32le(bytes, footer + 12);
  const flags = u32le(bytes, footer + 20);
  if (version !== 2000 || tagSize < 32 || tagSize > end) malformed();
  let start = end - tagSize;
  const hasHeader = Boolean(flags & 0x80000000);
  if (hasHeader) {
    if (start < 32 || !startsWithAscii(bytes.subarray(start - 32), 'APETAGEX')) malformed();
    start -= 32;
  }
  parseApeItems(bytes, start + (hasHeader ? 32 : 0), hasHeader ? start + tagSize : start + tagSize - 32, report, strip);
  addEntry(report, 'tag.ape', 'embedded', strip);
  stats.removed = true;
  return start;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processMp3(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 8) malformed();
  const report = newReport();
  const stats = { removed: false };

  let start = parseId3v2(bytes, 0, report, stripping, stats);
  start = parseApeLeading(bytes, start, report, stripping, stats);
  let end = bytes.length;
  for (let pass = 0; pass < 8; pass++) {
    const previous = end;
    end = parseId3v1(bytes, end, report, stripping, stats).end;
    end = parseLyrics3(bytes, end, report, stripping, stats);
    end = parseApeTrailing(bytes, end, report, stripping, stats);
    // Trailing ID3v2 with footer ("3DI").
    if (end >= 20 && String.fromCharCode(bytes[end - 10], bytes[end - 9], bytes[end - 8]) === '3DI') {
      const size = synchsafe(bytes, end - 4);
      const tagStart = end - 20 - size;
      if (tagStart < start || String.fromCharCode(bytes[tagStart], bytes[tagStart + 1], bytes[tagStart + 2]) !== 'ID3') malformed();
      const version = bytes[tagStart + 3];
      parseId3v2Frames(bytes, tagStart + 10, size, version, report, stripping);
      addEntry(report, 'tag.id3v2', 'embedded', stripping);
      end = tagStart;
      stats.removed = true;
    }
    if (end === previous) break;
  }
  if (end <= start || end - start < 4) malformed();
  if (!isMpegFrame(bytes, start)) malformed('mp3_stream');
  if (!stripping || !stats.removed) return { output: bytes, report, changed: false };
  return { output: slice(bytes, start, end - start, 'mp3_malformed'), report, changed: true };
}
