// RIFF/WAVE (including RF64) metadata sanitizer. Audio chunks are preserved
// byte-for-byte; LIST/INFO, bext, iXML, XMP, ID3 and unknown metadata chunks
// are removed and container sizes/padding are rebuilt.
import { addEntry, newReport } from './report.js';
import { reportTag } from './tags.js';
import {
  concatBytes, fail, fourcc, startsWithAscii, u32le, u64le, writeU32le, writeU64le,
} from './util.js';

const SAFE_IDS = new Set(['fmt ', 'data', 'fact', 'JUNK', 'PEAK', 'cue ', 'smpl']);

function malformed(code = 'wav_malformed') { fail(code); }

function parseInfo(data, report, strip) {
  let pos = 0;
  while (pos + 8 <= data.length) {
    const id = fourcc(data, pos, 'wav_malformed');
    const size = u32le(data, pos + 4, 'wav_malformed');
    if (pos + 8 + size > data.length) malformed();
    const value = data.subarray(pos + 8, pos + 8 + size);
    const map = {
      INAM: 'title', IART: 'artist', ICMT: 'comment', ICRD: 'date', ISFT: 'software',
      IENG: 'engineer', ICOP: 'copyright', IGNR: 'genre', IPRD: 'album', ITRK: 'track',
      IKEY: 'other', ISBJ: 'comment', ISRC: 'other', ICMS: 'author', IARL: 'other',
      ICMP: 'other', ICRP: 'copyright', IDPI: 'other', IMED: 'other', ISFT: 'software',
    };
    if (value.some((b) => b !== 0 && b !== 0x20)) reportTag(report, map[id] || 'other', strip);
    pos += 8 + size + (size & 1);
  }
  if (pos !== data.length) malformed();
}

function parseBext(data, report, strip) {
  if (data.length < 602) return;
  const fields = [
    [0, 256, 'comment'], [256, 32, 'author'], [288, 32, 'other'],
    [320, 10, 'date'], [330, 8, 'time'], [348, 64, 'device'],
  ];
  for (const [off, len, key] of fields) {
    if (off + len > data.length) continue;
    const part = data.subarray(off, off + Math.min(len, data.length - off));
    if (part.some((b) => b !== 0 && b !== 0x20)) reportTag(report, key, strip);
  }
  if (data.length > 602) {
    const history = data.subarray(602);
    if (history.some((b) => b !== 0 && b !== 0x20)) reportTag(report, 'comment', strip);
  }
}

function parseChunks(bytes) {
  if (bytes.length < 12) malformed();
  const magic = fourcc(bytes, 0, 'wav_malformed');
  if (magic !== 'RIFF' && magic !== 'RF64') malformed();
  if (fourcc(bytes, 8, 'wav_malformed') !== 'WAVE') malformed('wav_form');
  const chunks = [];
  let pos = 12;
  let ds64 = null;
  let riffSize = u32le(bytes, 4, 'wav_malformed');
  if (magic === 'RIFF' && riffSize + 8 !== bytes.length) malformed('wav_size');
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) malformed();
    const id = fourcc(bytes, pos, 'wav_malformed');
    let size = u32le(bytes, pos + 4, 'wav_malformed');
    if (magic === 'RF64' && id === 'ds64') {
      if (size < 28 || pos + 8 + size > bytes.length) malformed();
      const data = bytes.subarray(pos + 8, pos + 8 + size);
      ds64 = {
        riffSize: u64le(data, 0, 'wav_malformed'),
        dataSize: u64le(data, 8, 'wav_malformed'),
        raw: data,
      };
      riffSize = ds64.riffSize;
    }
    if (magic === 'RF64' && id === 'data' && size === 0xffffffff) {
      if (!ds64) malformed();
      size = ds64.dataSize;
    }
    const start = pos + 8;
    if (start + size > bytes.length) malformed();
    const pad = size & 1;
    const paddedEnd = start + size + pad;
    if (paddedEnd > bytes.length) malformed();
    chunks.push({ id, data: bytes.subarray(start, start + size), raw: bytes.subarray(pos, paddedEnd), size });
    pos = paddedEnd;
  }
  if (magic === 'RF64') {
    if (!ds64 || riffSize + 8 !== bytes.length) malformed('wav_size');
  }
  return { magic, chunks, ds64 };
}

function makeRiffChunk(id, data) {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i) & 0xff;
  writeU32le(out, 4, data.length);
  out.set(data, 8);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} strip
 */
export function processWav(bytes, strip) {
  const stripping = Boolean(strip);
  const { magic, chunks, ds64 } = parseChunks(bytes);
  const report = newReport();
  const outData = [];
  let changed = false;

  for (const chunk of chunks) {
    const { id, data } = chunk;
    if (id === 'ds64') {
      outData.push({ id, data });
      continue;
    }
    if (SAFE_IDS.has(id)) {
      outData.push({ id, data });
      continue;
    }
    if (id === 'LIST') {
      if (data.length < 4) malformed();
      const type = fourcc(data, 0, 'wav_malformed');
      if (type === 'INFO') parseInfo(data.subarray(4), report, stripping);
      addEntry(report, type === 'INFO' ? 'tag.wav.info' : 'tag.wav.list', 'embedded', stripping);
      if (!stripping) outData.push({ id, data });
      else changed = true;
      continue;
    }
    if (id === 'bext') {
      parseBext(data, report, stripping);
      addEntry(report, 'tag.wav.bext', 'embedded', stripping);
      if (!stripping) outData.push({ id, data });
      else changed = true;
      continue;
    }
    if (id === 'iXML' || id === 'axml' || id === '_PMX' || id === 'XMP ') {
      addEntry(report, /xmp|axml|pmx/i.test(id) || startsWithAscii(data, '<x:xmpmeta') ? 'xmp' : 'tag.wav.xml', 'embedded', stripping);
      if (!stripping) outData.push({ id, data });
      else changed = true;
      continue;
    }
    if (id === 'id3 ' || id === 'ID3 ') {
      addEntry(report, 'tag.id3v2', 'embedded', stripping);
      if (!stripping) outData.push({ id, data });
      else changed = true;
      continue;
    }
    addEntry(report, 'tag.wav.unknown', 'embedded', stripping);
    if (!stripping) outData.push({ id, data });
    else changed = true;
  }

  if (!stripping || !changed) return { output: bytes, report, changed: false };

  // RF64 ds64 is patched after the final size is known.
  const encoded = outData.map((c) => makeRiffChunk(c.id, c.data));
  let total = 12;
  for (const c of encoded) total += c.length;
  const output = new Uint8Array(total);
  const outMagic = magic;
  for (let i = 0; i < 4; i++) output[i] = outMagic.charCodeAt(i);
  writeU32le(output, 4, magic === 'RF64' ? 0xffffffff : total - 8);
  output.set([0x57, 0x41, 0x56, 0x45], 8);
  let offset = 12;
  for (let i = 0; i < encoded.length; i++) {
    output.set(encoded[i], offset);
    if (outData[i].id === 'ds64') {
      const dataStart = offset + 8;
      writeU64le(output, dataStart, total - 8);
      writeU64le(output, dataStart + 8, ds64 ? ds64.dataSize : 0);
    }
    offset += encoded[i].length;
  }
  return { output, report, changed: true };
}
