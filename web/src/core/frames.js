// Fixed-size encrypted records and padded control messages.
//
// Header (22 bytes): version u8 | channel u8 | fileId u32 | epoch u32 |
//                    counter u64 | ciphertextLength u32   (all integers big-endian)
// AAD = header || transcriptHash. Nonce = 4 zero bytes || counter.
// Keys are unique per transport (control) or per file epoch (data), so a
// counter starting at zero never repeats a (key, nonce) pair.
import { concatBytes, readU16be, readU32be, readU64be, utf8, utf8Decode, writeU16be, writeU32be, writeU64be } from './encoding.js';
import { ProtocolError } from './errors.js';
import { MAX_CONTROL_FRAME_BYTES } from './limits.js';

export const FRAME_VERSION = 1;
const CHANNEL_CONTROL = 1;
export const CHANNEL_DATA = 2;
const HEADER_BYTES = 22;
const TAG_BYTES = 16;

export const DATA_RECORD_BYTES = 16384;
export const DATA_CIPHERTEXT_BYTES = DATA_RECORD_BYTES - HEADER_BYTES;
export const DATA_PLAINTEXT_BYTES = DATA_CIPHERTEXT_BYTES - TAG_BYTES;
const DATA_KIND_BYTES = 3; // kind u8 + dataLength u16
export const MAX_DATA_CHUNK = DATA_PLAINTEXT_BYTES - DATA_KIND_BYTES; // 16343

export const RECORD_DATA = 1;
export const RECORD_NOISE = 2;
export const RECORD_END = 3;

export const CONTROL_BUCKETS = Object.freeze([256, 1024, 4096, 16384, 65536]);
export const MAX_CONTROL_JSON_BYTES = CONTROL_BUCKETS[CONTROL_BUCKETS.length - 1] - 4;

function subtle() {
  return globalThis.crypto.subtle;
}

function headerBytes({ channel, fileId, epoch, counter, cipherLen }) {
  const h = new Uint8Array(HEADER_BYTES);
  h[0] = FRAME_VERSION;
  h[1] = channel;
  writeU32be(h, 2, fileId);
  writeU32be(h, 6, epoch);
  writeU64be(h, 10, counter);
  writeU32be(h, 18, cipherLen);
  return h;
}

function nonceFor(counter) {
  const nonce = new Uint8Array(12);
  writeU64be(nonce, 4, counter);
  return nonce;
}

function checkCounter(counter) {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error('invalid counter');
}

async function encryptBytes(key, header, transcriptHash, plaintext) {
  const nonce = nonceFor(readU64be(header, 10));
  const aad = concatBytes(header, transcriptHash);
  const ciphertext = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, plaintext));
  return concatBytes(header, ciphertext);
}

function readHeader(frame) {
  if (!(frame instanceof Uint8Array) || frame.length < HEADER_BYTES + TAG_BYTES) throw new ProtocolError('frame_truncated');
  const header = frame.subarray(0, HEADER_BYTES);
  if (header[0] !== FRAME_VERSION) throw new ProtocolError('frame_version');
  const channel = header[1];
  const fileId = readU32be(header, 2);
  const epoch = readU32be(header, 6);
  const counter = readU64be(header, 10);
  const cipherLen = readU32be(header, 18);
  if (counter === null || cipherLen < TAG_BYTES || frame.length !== HEADER_BYTES + cipherLen) throw new ProtocolError('frame_length');
  return { header, channel, fileId, epoch, counter, cipherLen };
}

async function decryptFrame(key, transcriptHash, frame, parsed) {
  const { header, channel, fileId, epoch, counter, cipherLen } = parsed;
  const nonce = nonceFor(counter);
  const aad = concatBytes(header, transcriptHash);
  let plaintext;
  try {
    plaintext = new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, frame.subarray(HEADER_BYTES)));
  } catch {
    throw new ProtocolError('frame_auth');
  }
  return { channel, fileId, epoch, counter, plaintext };
}

function fillPadding(plaintext, offset, length, pad) {
  if (length === 0) return;
  const bytes = pad(length);
  if (!(bytes instanceof Uint8Array) || bytes.length < length) throw new Error('padding source failed');
  plaintext.set(bytes.subarray(0, length), offset);
}

function chooseBucket(length) {
  for (const bucket of CONTROL_BUCKETS) if (length <= bucket) return bucket;
  throw new ProtocolError('control_too_large');
}

export async function encodeControl(key, transcriptHash, counter, object, pad) {
  checkCounter(counter);
  const json = utf8(JSON.stringify(object));
  if (json.length === 0 || json.length > MAX_CONTROL_JSON_BYTES) throw new ProtocolError('control_too_large');
  const bucket = chooseBucket(4 + json.length);
  const plaintext = new Uint8Array(bucket);
  writeU32be(plaintext, 0, json.length);
  plaintext.set(json, 4);
  fillPadding(plaintext, 4 + json.length, bucket - 4 - json.length, pad);
  const cipherLen = bucket + TAG_BYTES;
  const header = headerBytes({ channel: CHANNEL_CONTROL, fileId: 0, epoch: 0, counter, cipherLen });
  return encryptBytes(key, header, transcriptHash, plaintext);
}

export async function decodeControl(key, transcriptHash, frame, expectedCounter) {
  checkCounter(expectedCounter);
  if (!(frame instanceof Uint8Array) || frame.length > MAX_CONTROL_FRAME_BYTES) throw new ProtocolError('control_frame_length');
  const parsed = readHeader(frame);
  if (parsed.channel !== CHANNEL_CONTROL || parsed.fileId !== 0 || parsed.epoch !== 0 || parsed.counter !== expectedCounter) {
    throw new ProtocolError('control_header');
  }
  const bucket = parsed.cipherLen - TAG_BYTES;
  if (!CONTROL_BUCKETS.includes(bucket)) throw new ProtocolError('control_bucket');
  const decoded = await decryptFrame(key, transcriptHash, frame, parsed);
  if (decoded.plaintext.length !== bucket) throw new ProtocolError('control_bucket');
  const jsonLen = readU32be(decoded.plaintext, 0);
  if (jsonLen < 2 || jsonLen > bucket - 4) throw new ProtocolError('control_length');
  let object;
  try {
    object = JSON.parse(utf8Decode(decoded.plaintext.subarray(4, 4 + jsonLen)));
  } catch {
    throw new ProtocolError('control_json');
  }
  if (object === null || typeof object !== 'object' || Array.isArray(object)) throw new ProtocolError('control_json');
  return object;
}

export async function encodeDataRecord(key, transcriptHash, { fileId, epoch, counter, kind, data = new Uint8Array(0) }, pad) {
  checkCounter(counter);
  if (!Number.isInteger(fileId) || fileId < 1 || fileId > 0xffffffff) throw new Error('invalid fileId');
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) throw new Error('invalid epoch');
  if (kind !== RECORD_DATA && kind !== RECORD_NOISE && kind !== RECORD_END) throw new Error('invalid record kind');
  if (kind === RECORD_DATA) {
    if (!(data instanceof Uint8Array) || data.length < 1 || data.length > MAX_DATA_CHUNK) throw new Error('invalid data chunk');
  } else if (data.length !== 0) {
    throw new Error('non-data record carries data');
  }
  const plaintext = new Uint8Array(DATA_PLAINTEXT_BYTES);
  plaintext[0] = kind;
  writeU16be(plaintext, 1, data.length);
  if (data.length) plaintext.set(data, DATA_KIND_BYTES);
  fillPadding(plaintext, DATA_KIND_BYTES + data.length, DATA_PLAINTEXT_BYTES - DATA_KIND_BYTES - data.length, pad);
  const cipherLen = DATA_CIPHERTEXT_BYTES;
  const header = headerBytes({ channel: CHANNEL_DATA, fileId, epoch, counter, cipherLen });
  const frame = await encryptBytes(key, header, transcriptHash, plaintext);
  if (frame.length !== DATA_RECORD_BYTES) throw new Error('data frame size invariant');
  return frame;
}

export async function decodeDataRecord(key, transcriptHash, frame, expected) {
  if (!(frame instanceof Uint8Array) || frame.length !== DATA_RECORD_BYTES) throw new ProtocolError('data_frame');
  const parsed = readHeader(frame);
  if (parsed.channel !== CHANNEL_DATA || parsed.cipherLen !== DATA_CIPHERTEXT_BYTES) throw new ProtocolError('data_frame');
  if (!expected || parsed.fileId !== expected.fileId || parsed.epoch !== expected.epoch || parsed.counter !== expected.counter) {
    throw new ProtocolError('data_header');
  }
  const decoded = await decryptFrame(key, transcriptHash, frame, parsed);
  if (decoded.plaintext.length !== DATA_PLAINTEXT_BYTES) throw new ProtocolError('data_frame');
  const p = decoded.plaintext;
  const kind = p[0];
  const length = readU16be(p, 1);
  if (kind === RECORD_DATA) {
    if (length < 1 || length > MAX_DATA_CHUNK) throw new ProtocolError('data_length');
    return { kind, fileId: decoded.fileId, epoch: decoded.epoch, counter: decoded.counter, data: p.slice(DATA_KIND_BYTES, DATA_KIND_BYTES + length) };
  }
  if ((kind === RECORD_NOISE || kind === RECORD_END) && length === 0) {
    return { kind, fileId: decoded.fileId, epoch: decoded.epoch, counter: decoded.counter, data: new Uint8Array(0) };
  }
  throw new ProtocolError('data_kind');
}
