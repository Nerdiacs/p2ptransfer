// Small bounds-checked binary helpers shared by metadata sanitizers.
// No DOM or worker globals belong here.

export function fail(code) {
  throw new Error(code);
}

export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

export function slice(bytes, offset, length, code = 'malformed') {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) fail(code);
  return bytes.subarray(offset, offset + length);
}

export function u16be(b, o, code) { slice(b, o, 2, code); return (b[o] << 8) | b[o + 1]; }
export function u32be(b, o, code) {
  slice(b, o, 4, code);
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
export function u32le(b, o, code) {
  slice(b, o, 4, code);
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
export function u64be(b, o, code) {
  const hi = u32be(b, o, code), lo = u32be(b, o + 4, code);
  return hi * 0x100000000 + lo;
}
export function u64le(b, o, code) {
  const lo = u32le(b, o, code), hi = u32le(b, o + 4, code);
  return hi * 0x100000000 + lo;
}

export function writeU16be(b, o, v) { b[o] = (v >>> 8) & 0xff; b[o + 1] = v & 0xff; }
export function writeU16le(b, o, v) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; }
export function writeU32be(b, o, v) { b[o] = (v >>> 24) & 0xff; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; }
export function writeU32le(b, o, v) { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff; }
export function writeU64be(b, o, v) {
  writeU32be(b, o, Math.floor(v / 0x100000000));
  writeU32be(b, o + 4, v >>> 0);
}
export function writeU64le(b, o, v) {
  writeU32le(b, o, v >>> 0);
  writeU32le(b, o + 4, Math.floor(v / 0x100000000));
}

export function fourcc(b, o, code) {
  slice(b, o, 4, code);
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

export function startsWithAscii(bytes, text) {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[i] !== (text.charCodeAt(i) & 0xff)) return false;
  return true;
}

const utf8 = new TextDecoder('utf-8', { fatal: false });
const latin1 = new TextDecoder('latin1');

export function decodeUtf8(bytes) { return utf8.decode(bytes); }
export function decodeLatin1(bytes) { return latin1.decode(bytes); }

export function align(value, n) {
  return (value + n - 1) & ~(n - 1);
}
