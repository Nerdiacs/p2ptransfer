import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deriveConnection, authToken, deriveControlKey, deriveFileKey, sha256 } from '../src/core/crypto.js';
import { encodeControl, encodeDataRecord, RECORD_DATA } from '../src/core/frames.js';
import { b64uDecode, bytesToHex } from '../src/core/encoding.js';

const vectors = JSON.parse(fs.readFileSync(new URL('./vectors/protocol-vectors.json', import.meta.url), 'utf8'));
const subtle = globalThis.crypto.subtle;

test('fixed JS protocol vectors remain stable (cross-checked independently in Go)', async () => {
  const hostPubRaw = b64uDecode(vectors.hostPubRaw);
  const guestPubRaw = b64uDecode(vectors.guestPubRaw);
  const hostPriv = await subtle.importKey('jwk', vectors.hostPrivateJWK, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const guestPriv = await subtle.importKey('jwk', vectors.guestPrivateJWK, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const hs = await deriveConnection({ privateKey: hostPriv, hostPubRaw, guestPubRaw, roomId: vectors.roomId, role: 'h' });
  const gs = await deriveConnection({ privateKey: guestPriv, hostPubRaw, guestPubRaw, roomId: vectors.roomId, role: 'g' });
  assert.equal(bytesToHex(hs.transcriptHash), vectors.transcriptHash);
  assert.deepEqual(hs.transcriptHash, gs.transcriptHash);
  assert.deepEqual(hs.sas, vectors.sas);
  assert.deepEqual(gs.sas, vectors.sas);

  const transportId = b64uDecode(vectors.transportId);
  assert.equal(bytesToHex(await authToken(hs.confirmHostKey, hs.transcriptHash, transportId, 'h')), vectors.hostAuthToken);
  assert.equal(bytesToHex(await authToken(gs.confirmGuestKey, gs.transcriptHash, transportId, 'g')), vectors.guestAuthToken);

  const zeroPad = (n) => new Uint8Array(n);
  const controlKey = await deriveControlKey(hs.masterKey, hs.transcriptHash, transportId, 'h2g');
  const controlFrame = await encodeControl(controlKey, hs.transcriptHash, vectors.control.counter, vectors.control.object, zeroPad);
  assert.equal(controlFrame.length, vectors.control.frameLength);
  assert.equal(bytesToHex(await sha256(controlFrame)), vectors.control.frameSha256);

  const fileKey = await deriveFileKey(hs.masterKey, hs.transcriptHash, vectors.data.fileId, vectors.data.epoch);
  const dataFrame = await encodeDataRecord(fileKey, hs.transcriptHash, {
    fileId: vectors.data.fileId, epoch: vectors.data.epoch, counter: vectors.data.counter, kind: RECORD_DATA,
    data: b64uDecode(vectors.data.plaintextB64),
  }, zeroPad);
  assert.equal(dataFrame.length, vectors.data.frameLength);
  assert.equal(bytesToHex(await sha256(dataFrame)), vectors.data.frameSha256);
});
