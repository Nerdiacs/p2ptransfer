// Native FLAC metadata block sanitizer. Audio frames are copied byte-for-byte;
// comments, pictures, application data, cue sheets and padding are removed.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import { concatBytes, fail, slice, u32le, u32be, writeU32be, decodeUtf8 } from './util.js';

function malformed(code = 'flac_malformed') { fail(code); }

function parseVorbisComments(data, report, strip) {
  let pos = 0;
  if (pos + 4 > data.length) malformed();
  const vendorLen = u32le(data, pos);
  pos += 4;
  if (pos + vendorLen > data.length) malformed();
  const vendor = data.subarray(pos, pos + vendorLen);
  pos += vendorLen;
  if (vendor.some((b) => b !== 0)) reportTag(report, 'vendor', strip);
  if (pos + 4 > data.length) malformed();
  const count = u32le(data, pos);
  pos += 4;
  if (count > 100000) malformed();
  for (let i = 0; i < count; i++) {
    if (pos + 4 > data.length) malformed();
    const len = u32le(data, pos);
    pos += 4;
    if (len > 16 * 1024 * 1024 || pos + len > data.length) malformed();
    const text = decodeUtf8(data.subarray(pos, pos + len));
    pos += len;
    const eq = text.indexOf('=');
    const key = (eq >= 0 ? text.slice(0, eq) : text).trim();
    if (/^metadatabl|coverart/i.test(key)) reportTag(report, 'picture', strip);
    else reportTag(report, key || 'other', strip);
  }
  if (pos !== data.length) malformed();
}

function parsePicture(data, report, strip) {
  if (data.length < 32) malformed();
  let pos = 4; // picture type
  const mimeLen = u32be(data, pos); pos += 4;
  if (pos + mimeLen > data.length) malformed();
  pos += mimeLen;
  if (pos + 4 > data.length) malformed();
  const descLen = u32be(data, pos); pos += 4;
  if (pos + descLen > data.length) malformed();
  pos += descLen;
  if (pos + 16 > data.length) malformed();
  pos += 16;
  if (pos + 4 > data.length) malformed();
  const dataLen = u32be(data, pos); pos += 4;
  if (pos + dataLen !== data.length) malformed();
  addEntry(report, 'tag.picture', 'embedded', strip);
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processFlac(bytes, strip) {
  const stripping = Boolean(strip);
  if (bytes.length < 4 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'fLaC') malformed('flac_header');
  const report = newReport();
  const blocks = [];
  let pos = 4;
  let sawStreamInfo = false;
  let sawLast = false;
  for (let index = 0; index < 256; index++) {
    if (pos + 4 > bytes.length) malformed();
    const header = bytes[pos];
    const last = Boolean(header & 0x80);
    const type = header & 0x7f;
    const length = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    pos += 4;
    if (pos + length > bytes.length) malformed();
    const data = bytes.subarray(pos, pos + length);
    pos += length;
    if (index === 0) {
      if (type !== 0 || length !== 34) malformed('flac_streaminfo');
      sawStreamInfo = true;
    }
    if (type === 0) {
      blocks.push({ type, data });
      if (index !== 0) addEntry(report, 'flac.streaminfo', 'device', stripping);
    } else if (type === 1) {
      // Padding carries no user metadata; omit from compacted output.
      addEntry(report, 'flac.padding', 'embedded', stripping);
    } else if (type === 2) {
      addEntry(report, 'flac.application', 'embedded', stripping);
      if (!stripping) blocks.push({ type, data });
    } else if (type === 3) {
      blocks.push({ type, data }); // seek table: technical index, no personal data
    } else if (type === 4) {
      parseVorbisComments(data, report, stripping);
      addEntry(report, 'tag.vorbis.comment', 'embedded', stripping);
      if (!stripping) blocks.push({ type, data });
    } else if (type === 5) {
      addEntry(report, 'flac.cuesheet', 'embedded', stripping);
      if (!stripping) blocks.push({ type, data });
    } else if (type === 6) {
      parsePicture(data, report, stripping);
      if (!stripping) blocks.push({ type, data });
    } else {
      addEntry(report, 'flac.unknown', 'embedded', stripping);
      if (!stripping) blocks.push({ type, data });
    }
    if (last) { sawLast = true; break; }
  }
  if (!sawStreamInfo || !sawLast) malformed();
  if (!stripping) return { output: bytes, report, changed: false };
  const parts = [Uint8Array.from([0x66, 0x4c, 0x61, 0x43])];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const isLast = i === blocks.length - 1;
    const head = new Uint8Array(4);
    head[0] = (isLast ? 0x80 : 0) | b.type;
    head[1] = (b.data.length >>> 16) & 0xff;
    head[2] = (b.data.length >>> 8) & 0xff;
    head[3] = b.data.length & 0xff;
    parts.push(head, b.data);
  }
  parts.push(slice(bytes, pos, bytes.length - pos, 'flac_malformed'));
  const output = concatBytes(parts);
  const changed = output.length !== bytes.length || output.some((b, i) => b !== bytes[i]);
  return { output: changed ? output : bytes, report, changed };
}
