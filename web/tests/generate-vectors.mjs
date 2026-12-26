// Generates deterministic cross-language protocol vectors. Run after intentional
// protocol changes: node tests/generate-vectors.mjs
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deriveConnection, authToken, deriveControlKey, deriveFileKey } from '../src/core/crypto.js';
import { encodeControl, encodeDataRecord, RECORD_DATA } from '../src/core/frames.js';
import { sha256 } from '../src/core/crypto.js';
import { bytesToHex, b64uEncode, b64uDecode } from '../src/core/encoding.js';

const subtle = globalThis.crypto.subtle;
const h = (s) => crypto.createHash('sha256').update(s).digest();
const dHost = h('p2pft-vector-host-key-v1');
const dGuest = h('p2pft-vector-guest-key-v1');
export function fixedIdentity(d) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey(); // 0x04 || x || y
  const jwk = { kty: 'EC', crv: 'P-256', x: b64uEncode(pub.subarray(1, 33)), y: b64uEncode(pub.subarray(33, 65)), d: b64uEncode(d), ext: false, key_ops: ['deriveBits'] };
  return { jwk, publicKeyRaw: new Uint8Array(pub), d: new Uint8Array(d) };
}

async function main() {
  const host = fixedIdentity(dHost);
  const guest = fixedIdentity(dGuest);
  const hostPriv = await subtle.importKey('jwk', host.jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const guestPriv = await subtle.importKey('jwk', guest.jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const roomId = b64uEncode(Uint8Array.from({ length: 16 }, (_, i) => i + 1));
  const hs = await deriveConnection({ privateKey: hostPriv, hostPubRaw: host.publicKeyRaw, guestPubRaw: guest.publicKeyRaw, roomId, role: 'h' });
  const gs = await deriveConnection({ privateKey: guestPriv, hostPubRaw: host.publicKeyRaw, guestPubRaw: guest.publicKeyRaw, roomId, role: 'g' });
  if (JSON.stringify(hs.sas) !== JSON.stringify(gs.sas)) throw new Error('SAS mismatch');

  const transportId = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
  const hostToken = await authToken(hs.confirmHostKey, hs.transcriptHash, transportId, 'h');
  const guestToken = await authToken(gs.confirmGuestKey, gs.transcriptHash, transportId, 'g');

  const zeroPad = (n) => new Uint8Array(n);
  const controlKey = await deriveControlKey(hs.masterKey, hs.transcriptHash, transportId, 'h2g');
  const controlObj = { t: 'vector', value: 42, text: 'hello' };
  const controlFrame = await encodeControl(controlKey, hs.transcriptHash, 3, controlObj, zeroPad);

  const fileKey = await deriveFileKey(hs.masterKey, hs.transcriptHash, 7, 2);
  const data = new TextEncoder().encode('hello encrypted world');
  const dataFrame = await encodeDataRecord(fileKey, hs.transcriptHash, { fileId: 7, epoch: 2, counter: 5, kind: RECORD_DATA, data }, zeroPad);

  const out = {
    comment: 'Deterministic vectors for p2pft protocol v1. Fixed private keys are test-only.',
    hostPrivateD: bytesToHex(dHost).slice(0, 16) + '…',
    guestPrivateD: bytesToHex(dGuest).slice(0, 16) + '…',
    vectorSource: 'web/tests/generate-vectors.mjs',
    hostPubRaw: b64uEncode(host.publicKeyRaw),
    guestPubRaw: b64uEncode(guest.publicKeyRaw),
    hostPrivateJWK: { ...host.jwk, d: b64uEncode(dHost) },
    guestPrivateJWK: { ...guest.jwk, d: b64uEncode(dGuest) },
    roomId,
    transportId: b64uEncode(transportId),
    transcriptHash: bytesToHex(hs.transcriptHash),
    sas: hs.sas,
    hostAuthToken: bytesToHex(hostToken),
    guestAuthToken: bytesToHex(guestToken),
    control: {
      counter: 3, object: controlObj, frameLength: controlFrame.length,
      frameSha256: bytesToHex(await sha256(controlFrame)),
      keyInfo: `p2pft/v1/ctrl/h2g/${b64uEncode(transportId)}`,
    },
    data: {
      fileId: 7, epoch: 2, counter: 5, kind: RECORD_DATA, plaintextB64: b64uEncode(data),
      frameLength: dataFrame.length, frameSha256: bytesToHex(await sha256(dataFrame)),
      keyInfo: 'p2pft/v1/data/7/2',
    },
  };
  fs.writeFileSync(fileURLToPath(new URL('./vectors/protocol-vectors.json', import.meta.url)), JSON.stringify(out, null, 2) + '\n');
}
main().catch((e) => { console.error(e); process.exit(1); });
