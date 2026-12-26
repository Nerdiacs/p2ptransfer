// All application-layer cryptography. Algorithm identifiers are fixed; there is
// no negotiation, so an attacker cannot force a downgrade.
import { b64uEncode, concatBytes, randomBytes, timingSafeEqual, u16be, u32be, utf8, utf8Decode } from './encoding.js';

export const PROTOCOL_VERSION = 1;
export const CURVE = 'P-256';
export const SAS_SYMBOLS = [
  '🍎', '🍊', '🍋', '🍉', '🍇', '🍓', '🍒', '🍑', '🥭', '🍍', '🥥', '🥝', '🍅', '🥑', '🥦', '🥕',
  '🌽', '🥔', '🍄', '🥬', '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮',
  '🐷', '🐸', '🐵', '🐔', '🐧', '🐦', '🐤', '🦆', '🚗', '🚕', '🚌', '🚑', '🚒', '🚜', '🛴', '🚲',
  '🚂', '🚁', '🚀', '🚤', '🚢', '🚦', '⚓', '⚽', '🏀', '🏈', '🎾', '🏐', '🎱', '🎸', '🎺', '🎲',
];

const DOMAIN = 'p2pft/v1/';

function subtle() {
  return globalThis.crypto.subtle;
}

export async function sha256(bytes) {
  return new Uint8Array(await subtle().digest('SHA-256', bytes));
}

export async function generateIdentity() {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: CURVE }, false, ['deriveBits']);
  const publicKeyRaw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKeyRaw };
}

export function validPublicKeyBytes(raw) {
  return raw instanceof Uint8Array && raw.length === 65 && raw[0] === 0x04;
}

export async function importPeerPublic(raw) {
  if (!validPublicKeyBytes(raw)) throw new Error('invalid public key');
  // Web Crypto validates that the uncompressed point is on P-256.
  return subtle().importKey('raw', raw, { name: 'ECDH', namedCurve: CURVE }, false, []);
}

export async function computeTranscript(roomId, hostPubRaw, guestPubRaw) {
  if (!validPublicKeyBytes(hostPubRaw) || !validPublicKeyBytes(guestPubRaw)) throw new Error('invalid public key');
  const label = utf8(DOMAIN + 'transcript');
  const room = utf8(roomId);
  if (room.length !== 22) throw new Error('invalid room id');
  return sha256(concatBytes(label, new Uint8Array([0]), u16be(room.length), room, u16be(hostPubRaw.length), hostPubRaw, u16be(guestPubRaw.length), guestPubRaw));
}

async function deriveBits(masterKey, salt, label, bits) {
  return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(DOMAIN + label) }, masterKey, bits));
}

async function hmacKeyFromBits(masterKey, salt, label) {
  const raw = await deriveBits(masterKey, salt, label, 256);
  try {
    return await subtle().importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  } finally {
    raw.fill(0);
  }
}

// Maps the 16-byte SAS material to 6 symbols (36 bits) + 6 digits (uniform 64-bit reduction).
export function formatSas(material) {
  if (!(material instanceof Uint8Array) || material.length < 16) throw new Error('invalid SAS material');
  let emojiBits = 0n;
  for (let i = 0; i < 5; i++) emojiBits = (emojiBits << 8n) | BigInt(material[i]);
  emojiBits >>= 4n; // 36 bits
  const symbols = [];
  for (let i = 5; i >= 0; i--) symbols.push(SAS_SYMBOLS[Number((emojiBits >> BigInt(i * 6)) & 63n)]);
  let digitBits = 0n;
  for (let i = 8; i < 16; i++) digitBits = (digitBits << 8n) | BigInt(material[i]);
  const digits = (digitBits % 1000000n).toString().padStart(6, '0');
  return { symbols, digits };
}

export function sasText(sas) {
  return `${sas.symbols.join(' ')}  ${sas.digits.slice(0, 3)} ${sas.digits.slice(3)}`;
}

// Derive all long-lived session keys from one ephemeral ECDH exchange.
export async function deriveConnection({ privateKey, hostPubRaw, guestPubRaw, roomId, role }) {
  if (role !== 'h' && role !== 'g') throw new Error('invalid role');
  const transcriptHash = await computeTranscript(roomId, hostPubRaw, guestPubRaw);
  const peerRaw = role === 'h' ? guestPubRaw : hostPubRaw;
  const peerKey = await importPeerPublic(peerRaw);
  const shared = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256));
  let masterKey;
  try {
    masterKey = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  } finally {
    shared.fill(0);
  }
  const confirmHostKey = await hmacKeyFromBits(masterKey, transcriptHash, 'confirm-host');
  const confirmGuestKey = await hmacKeyFromBits(masterKey, transcriptHash, 'confirm-guest');
  const sasMaterial = await deriveBits(masterKey, transcriptHash, 'sas', 128);
  let sas;
  try {
    sas = formatSas(sasMaterial);
  } finally {
    sasMaterial.fill(0);
  }
  return { masterKey, transcriptHash, confirmHostKey, confirmGuestKey, sas };
}

export async function authToken(confirmKey, transcriptHash, transportId, role) {
  const message = concatBytes(utf8(DOMAIN + 'auth'), new Uint8Array([0]), utf8(role), new Uint8Array([0]), transcriptHash, transportId);
  return new Uint8Array(await subtle().sign('HMAC', confirmKey, message));
}

export async function verifyAuthToken(confirmKey, token, transcriptHash, transportId, role) {
  const message = concatBytes(utf8(DOMAIN + 'auth'), new Uint8Array([0]), utf8(role), new Uint8Array([0]), transcriptHash, transportId);
  return subtle().verify('HMAC', confirmKey, token, message);
}

export async function deriveControlKey(masterKey, transcriptHash, transportId, direction) {
  if (direction !== 'h2g' && direction !== 'g2h') throw new Error('invalid control direction');
  const raw = await deriveBits(masterKey, transcriptHash, `ctrl/${direction}/${b64uEncode(transportId)}`, 256);
  try {
    return await subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

export async function deriveFileKey(masterKey, transcriptHash, fileId, epoch) {
  if (!Number.isInteger(fileId) || fileId < 1 || fileId > 0xffffffff) throw new Error('invalid file id');
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) throw new Error('invalid epoch');
  const raw = await deriveBits(masterKey, transcriptHash, `data/${fileId}/${epoch}`, 256);
  try {
    return await subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

export async function deriveRawForTest(label, masterKey, transcriptHash, bits = 256) {
  return deriveBits(masterKey, transcriptHash, label, bits);
}

export function equalBytes(a, b) {
  return timingSafeEqual(a, b);
}

export { randomBytes, utf8, utf8Decode };
