import test from 'node:test';
import assert from 'node:assert/strict';
import { b64uDecode, b64uEncode, utf8 } from '../src/core/encoding.js';
import {
  generateIdentity, deriveConnection, computeTranscript, authToken, verifyAuthToken,
  deriveControlKey, deriveFileKey, deriveRawForTest, formatSas, SAS_SYMBOLS,
} from '../src/core/crypto.js';
import {
  encodeControl, decodeControl, encodeDataRecord, decodeDataRecord, CONTROL_BUCKETS,
  DATA_RECORD_BYTES, DATA_CIPHERTEXT_BYTES, DATA_PLAINTEXT_BYTES, MAX_DATA_CHUNK,
  RECORD_DATA, RECORD_NOISE, RECORD_END, MAX_CONTROL_JSON_BYTES,
} from '../src/core/frames.js';
import { computeMerkleRoot, computeMerkleRootFromBytes, MerkleAccumulator, rootToB64 } from '../src/core/merkle.js';
import {
  sanitizeFilename, validateManifest, validateManifestUpdate, validateManifestTransition,
  MAX_FILE_BYTES, MAX_MANIFEST_BYTES,
} from '../src/core/manifest.js';
import { decoyCount, maxDecoysForBytes, PadPool } from '../src/core/padding.js';
import { randomBytes, randomId } from '../src/core/encoding.js';

const fixedPad = (n) => new Uint8Array(n).fill(0xa5);

async function connectedPair() {
  const h = await generateIdentity();
  const g = await generateIdentity();
  const room = randomId();
  const host = await deriveConnection({ privateKey: h.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId: room, role: 'h' });
  const guest = await deriveConnection({ privateKey: g.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId: room, role: 'g' });
  return { h, g, host, guest, room };
}

test('base64url is canonical and strict', () => {
  const bytes = randomBytes(65);
  const text = b64uEncode(bytes);
  assert.deepEqual(b64uDecode(text), bytes);
  assert.equal(b64uDecode(text + '='), null);
  assert.equal(b64uDecode('a'), null);
  assert.equal(b64uDecode('!!!!'), null);
});

test('ECDH handshake yields identical SAS and cross-verifying transport authentication', async () => {
  const { h, g, host, guest, room } = await connectedPair();
  assert.equal(host.sas.digits, guest.sas.digits);
  assert.deepEqual(host.sas.symbols, guest.sas.symbols);
  assert.equal(host.sas.symbols.length, 6);
  assert.match(host.sas.digits, /^\d{6}$/);
  assert.deepEqual(host.transcriptHash, guest.transcriptHash);
  assert.notDeepEqual(host.transcriptHash, await computeTranscript(room, g.publicKeyRaw, h.publicKeyRaw));

  const transportId = randomBytes(16);
  const hostToken = await authToken(host.confirmHostKey, host.transcriptHash, transportId, 'h');
  const guestToken = await authToken(guest.confirmGuestKey, guest.transcriptHash, transportId, 'g');
  assert.equal(await verifyAuthToken(guest.confirmHostKey, hostToken, guest.transcriptHash, transportId, 'h'), true);
  assert.equal(await verifyAuthToken(host.confirmGuestKey, guestToken, host.transcriptHash, transportId, 'g'), true);
  assert.equal(await verifyAuthToken(host.confirmGuestKey, guestToken, host.transcriptHash, randomBytes(16), 'g'), false);
  assert.equal(await verifyAuthToken(host.confirmGuestKey, guestToken, host.transcriptHash, transportId, 'h'), false);
  hostToken[0] ^= 1;
  assert.equal(await verifyAuthToken(guest.confirmHostKey, hostToken, guest.transcriptHash, transportId, 'h'), false);
});

test('SAS format is deterministic and uses all 64 distinct symbols', () => {
  assert.equal(SAS_SYMBOLS.length, 64);
  assert.equal(new Set(SAS_SYMBOLS).size, 64);
  const material = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
  const sas = formatSas(material);
  assert.equal(sas.symbols.length, 6);
  assert.match(sas.digits, /^\d{6}$/);
  assert.deepEqual(formatSas(material), sas);
  for (const symbol of sas.symbols) assert.ok(SAS_SYMBOLS.includes(symbol));
});

test('control frames round-trip, hide lengths in buckets and reject tampering', async () => {
  const { host, guest } = await connectedPair();
  const transportId = randomBytes(16);
  const h2g = await deriveControlKey(host.masterKey, host.transcriptHash, transportId, 'h2g');
  const h2gAtGuest = await deriveControlKey(guest.masterKey, guest.transcriptHash, transportId, 'h2g');
  const g2hAtHost = await deriveControlKey(host.masterKey, host.transcriptHash, transportId, 'g2h');
  const g2h = await deriveControlKey(guest.masterKey, guest.transcriptHash, transportId, 'g2h');
  for (const obj of [{ t: 'a' }, { t: 'x', s: 'y'.repeat(300) }, { t: 'big', s: 'z'.repeat(5000) }]) {
    const frame = await encodeControl(h2g, host.transcriptHash, 7, obj, fixedPad);
    const headerCipherLen = new DataView(frame.buffer).getUint32(18, false);
    assert.ok(CONTROL_BUCKETS.includes(headerCipherLen - 16));
    assert.equal(headerCipherLen - 16, frame.length - 22 - 16);
    const decoded = await decodeControl(h2gAtGuest, guest.transcriptHash, frame, 7);
    assert.deepEqual(decoded, obj);
    await assert.rejects(() => decodeControl(h2gAtGuest, guest.transcriptHash, frame, 8));
    const bad = frame.slice();
    bad[30] ^= 0x80;
    await assert.rejects(() => decodeControl(h2gAtGuest, guest.transcriptHash, bad, 7));
    await assert.rejects(() => decodeControl(g2h, guest.transcriptHash, frame, 7));
    assert.ok(g2hAtHost);
  }
  await assert.rejects(() => encodeControl(h2g, host.transcriptHash, 0, { s: 'x'.repeat(MAX_CONTROL_JSON_BYTES) }, fixedPad));
});

test('data records are fixed size and authenticated; padding and noise are opaque', async () => {
  const { host, guest } = await connectedPair();
  const key = await deriveFileKey(host.masterKey, host.transcriptHash, 1, 0);
  const gkey = await deriveFileKey(guest.masterKey, guest.transcriptHash, 1, 0);
  const data = randomBytes(1000);
  const frame = await encodeDataRecord(key, host.transcriptHash, { fileId: 1, epoch: 0, counter: 0, kind: RECORD_DATA, data }, fixedPad);
  assert.equal(frame.length, DATA_RECORD_BYTES);
  assert.equal(DATA_CIPHERTEXT_BYTES, DATA_PLAINTEXT_BYTES + 16);
  const decoded = await decodeDataRecord(gkey, guest.transcriptHash, frame, { fileId: 1, epoch: 0, counter: 0 });
  assert.equal(decoded.kind, RECORD_DATA);
  assert.deepEqual(decoded.data, data);
  // Same plaintext with different counters produces unrelated ciphertext.
  const frame2 = await encodeDataRecord(key, host.transcriptHash, { fileId: 1, epoch: 0, counter: 1, kind: RECORD_DATA, data }, fixedPad);
  assert.notDeepEqual(frame.subarray(22), frame2.subarray(22));
  // Noise and END carry no data.
  for (const kind of [RECORD_NOISE, RECORD_END]) {
    const nf = await encodeDataRecord(key, host.transcriptHash, { fileId: 1, epoch: 0, counter: 2, kind }, fixedPad);
    const nd = await decodeDataRecord(gkey, guest.transcriptHash, nf, { fileId: 1, epoch: 0, counter: 2 });
    assert.equal(nd.kind, kind);
    assert.equal(nd.data.length, 0);
  }
  await assert.rejects(() => encodeDataRecord(key, host.transcriptHash, { fileId: 1, epoch: 0, counter: 0, kind: RECORD_DATA, data: new Uint8Array(MAX_DATA_CHUNK + 1) }, fixedPad));
  await assert.rejects(() => encodeDataRecord(key, host.transcriptHash, { fileId: 1, epoch: 0, counter: 0, kind: RECORD_END, data }, fixedPad));
  await assert.rejects(() => decodeDataRecord(gkey, guest.transcriptHash, frame, { fileId: 1, epoch: 1, counter: 0 }));
  const wrongKey = await deriveFileKey(guest.masterKey, guest.transcriptHash, 1, 1);
  await assert.rejects(() => decodeDataRecord(wrongKey, guest.transcriptHash, frame, { fileId: 1, epoch: 0, counter: 0 }));
});

test('largest data chunk fits exactly', async () => {
  const { host, guest } = await connectedPair();
  const a = await deriveFileKey(host.masterKey, host.transcriptHash, 2, 3);
  const b = await deriveFileKey(guest.masterKey, guest.transcriptHash, 2, 3);
  const data = randomBytes(MAX_DATA_CHUNK);
  assert.equal(DATA_PLAINTEXT_BYTES, MAX_DATA_CHUNK + 3);
  const f = await encodeDataRecord(a, host.transcriptHash, { fileId: 2, epoch: 3, counter: 0, kind: RECORD_DATA, data }, fixedPad);
  assert.equal(f.length, DATA_RECORD_BYTES);
  assert.deepEqual((await decodeDataRecord(b, guest.transcriptHash, f, { fileId: 2, epoch: 3, counter: 0 })).data, data);
});

test('Merkle roots are deterministic, streaming and content-sensitive', async () => {
  const empty = await computeMerkleRoot(new Blob([]));
  assert.equal(empty.length, 32);
  const one = await computeMerkleRoot(new Blob([utf8('hello')]));
  const two = await computeMerkleRoot(new Blob([utf8('hello')]));
  assert.deepEqual(one, two);
  assert.notDeepEqual(empty, one);
  const other = await computeMerkleRoot(new Blob([utf8('hellp')]));
  assert.notDeepEqual(one, other);
  assert.equal(rootToB64(one).length, 43);
  // Cross the 1 MiB leaf boundary.
  const data = randomBytes(1024 * 1024 + 17);
  const big = await computeMerkleRoot(new Blob([data]));
  assert.equal(big.length, 32);
  const big2 = await computeMerkleRoot(new Blob([data.subarray(0, 1024 * 1024), data.subarray(1024 * 1024)]));
  assert.deepEqual(big, big2);
  data[data.length - 1] ^= 1;
  assert.notDeepEqual(big, await computeMerkleRoot(new Blob([data])));
});

test('filename sanitizer handles traversal, controls, reserved names and byte limits', () => {
  const cases = [
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\photo.jpg', 'photo.jpg'],
    ['bad\u0000name\u202Etxt.exe', 'badnametxt.exe'],
    ['  hello.  ', 'hello'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['a:b*c?.png', 'a_b_c_.png'],
    ['', 'file'],
    ['..', 'file'],
    ['x'.repeat(300) + '.jpeg', 'x'.repeat(195) + '.jpeg'],
    ['😀'.repeat(60) + '.png', '😀'.repeat(49) + '.png'],
  ];
  for (const [input, expected] of cases) assert.equal(sanitizeFilename(input), expected, input);
  assert.equal(Buffer.byteLength(sanitizeFilename('😀'.repeat(60) + '.png')), Buffer.byteLength('😀'.repeat(49) + '.png'));
  assert.ok(Buffer.byteLength(sanitizeFilename('x'.repeat(300) + '.jpeg')) <= 200);
  assert.ok(Buffer.byteLength(sanitizeFilename('_' + 'a'.repeat(300) + '.txt')) <= 200);
  for (const input of ['CON' + 'x'.repeat(300) + '.txt', 'NUL' + 'x'.repeat(300) + '.png']) {
    const name = sanitizeFilename(input);
    assert.ok(Buffer.byteLength(name) <= 200);
    assert.ok(!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
  }
});

test('manifest validation rejects non-canonical and malformed data', () => {
  const root = rootToB64(randomBytes(32));
  const good = { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a.txt', size: 3, root }] };
  assert.deepEqual(validateManifest(good), good);
  assert.deepEqual(validateManifest({ t: 'manifest', rev: 7, files: [] }), { t: 'manifest', rev: 7, files: [] });
  assert.equal(validateManifest({ t: 'manifest', rev: 3, files: [{ id: 0xffffffff, name: 'z', size: 0, root }] }).files[0].id, 0xffffffff);
  const bad = [
    null, [], {}, { t: 'x', rev: 1, files: [] }, { t: 'manifest', files: [] },
    { t: 'manifest', rev: 0, files: [] }, { t: 'manifest', rev: 0x100000000, files: [] }, { t: 'manifest', rev: 1.5, files: [] },
    { t: 'manifest', rev: 1, files: [{ id: 0, name: 'a', size: 1, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 0x100000000, name: 'a', size: 1, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: '../a', size: 1, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: 'CON', size: 1, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a', size: -1, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a', size: 1.5, root }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a', size: 1, root: root.slice(0, 42) }] },
    { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a', size: 1, root, extra: 1 }] },
    { t: 'manifest', rev: 1, files: Array.from({ length: 33 }, (_, i) => ({ id: i + 1, name: `f${i}`, size: 0, root })) },
    JSON.parse(`{"t":"manifest","rev":1,"files":[{"id":1,"name":"a","size":1,"root":"${root}","__proto__":{}}]}`),
  ];
  for (const value of bad) assert.throws(() => validateManifest(value));
  // Duplicate ids.
  assert.throws(() => validateManifest({ t: 'manifest', rev: 1, files: [{ id: 1, name: 'a', size: 0, root }, { id: 1, name: 'b', size: 0, root }] }));
});

test('manifest updates are immutable, append-only, monotonic and never reuse ids', () => {
  const root = rootToB64(randomBytes(32));
  const another = rootToB64(randomBytes(32));
  const prev = { t: 'manifest', rev: 1, files: [
    { id: 2, name: 'a.txt', size: 3, root },
    { id: 5, name: 'b.txt', size: 4, root: another },
  ] };
  const update = { t: 'manifest_update', rev: 2, files: [
    { id: 5, name: 'b.txt', size: 4, root: another },
    { id: 9, name: 'c.txt', size: 0, root },
  ] };
  assert.deepEqual(validateManifestUpdate(update, prev, 5), update);
  assert.deepEqual(validateManifestUpdate({ t: 'manifest_update', rev: 4, files: [] }, prev, 5), { t: 'manifest_update', rev: 4, files: [] });
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 1, files: update.files }, prev, 5));
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 2, files: prev.files }, prev, 5));
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 2, files: [
    { id: 2, name: 'changed.txt', size: 3, root }, { id: 5, name: 'b.txt', size: 4, root: another },
  ] }, prev, 5));
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 2, files: [
    { id: 5, name: 'b.txt', size: 4, root: another }, { id: 2, name: 'a.txt', size: 3, root },
  ] }, prev, 5));
  // Reusing a removed id or adding before surviving entries is rejected.
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 2, files: [
    { id: 1, name: 'new.txt', size: 0, root },
  ] }, prev, 5));
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 2, files: [
    { id: 9, name: 'new.txt', size: 0, root },
    { id: 2, name: 'a.txt', size: 3, root }, { id: 5, name: 'b.txt', size: 4, root: another },
  ] }, prev, 5));
  // highestSeen also blocks reuse after earlier removals.
  const emptied = { t: 'manifest', rev: 3, files: [] };
  assert.deepEqual(validateManifestTransition(prev, { t: 'manifest', rev: 2, files: [] }, 5).removed, 2);
  assert.deepEqual(validateManifestTransition(emptied, { t: 'manifest', rev: 4, files: [
    { id: 6, name: 'first.txt', size: 0, root },
  ] }, 5), { added: 1, removed: 0 });
  assert.throws(() => validateManifestUpdate({ t: 'manifest_update', rev: 4, files: [
    { id: 5, name: 'reused.txt', size: 0, root },
  ] }, emptied, 5));
  assert.throws(() => validateManifestUpdate({ t: 'manifest', rev: 4, files: [
    { id: 10, name: 'first.txt', size: 0, root }, { id: 9, name: 'second.txt', size: 0, root },
  ] }, emptied, 5));
});

test('padding counts vary with randomness and stay bounded', () => {
  assert.equal(decoyCount('off', 1_000_000, 0.99), 0);
  const a = decoyCount('balanced', 10_000_000, 0.01);
  const b = decoyCount('balanced', 10_000_000, 0.99);
  assert.ok(a >= 1 && b > a);
  assert.ok(b * 16384 <= 1_000_000 + 16384 * 2);
  const strongSmall = decoyCount('strong', 10_000_000, 0.99);
  assert.ok(strongSmall > b);
  assert.ok(decoyCount('strong', 2_000_000_000, 0.99) <= Math.ceil((128 * 1024 * 1024) / MAX_DATA_CHUNK) + 1);
  assert.ok(decoyCount('balanced', 5, 0) >= 1);
  assert.ok(maxDecoysForBytes(10_000_000) > strongSmall);
  for (const badMode of ['x', '', null]) assert.throws(() => decoyCount(badMode, 10, 0.5));
  for (const bad of [-0.1, 1, NaN, Infinity, '0.5', null]) assert.throws(() => decoyCount('balanced', 10, bad));
  const pool = new PadPool(64);
  const x = pool.take(32), y = pool.take(32), z = pool.take(16);
  assert.equal(x.length + y.length + z.length, 80);
  assert.notDeepEqual(x, new Uint8Array(32));
});

test('derived keys differ by file, epoch and direction', async () => {
  const { host, guest } = await connectedPair();
  const t = randomId();
  const keyA = await deriveControlKey(host.masterKey, host.transcriptHash, randomBytes(16), 'h2g');
  const raw1 = await deriveRawForTest('data/1/0', host.masterKey, host.transcriptHash);
  const raw2 = await deriveRawForTest('data/1/1', host.masterKey, host.transcriptHash);
  const raw3 = await deriveRawForTest('data/2/0', host.masterKey, host.transcriptHash);
  assert.notDeepEqual(raw1, raw2);
  assert.notDeepEqual(raw1, raw3);
  const g1 = await deriveRawForTest('data/1/0', guest.masterKey, guest.transcriptHash);
  assert.deepEqual(raw1, g1);
  const c1 = await deriveRawForTest(`ctrl/h2g/${t}`, host.masterKey, host.transcriptHash);
  const c2 = await deriveRawForTest(`ctrl/g2h/${t}`, host.masterKey, host.transcriptHash);
  assert.notDeepEqual(c1, c2);
  assert.ok(keyA);
});

test('different room IDs produce different transcripts and SAS', async () => {
  const h = await generateIdentity();
  const g = await generateIdentity();
  const hostPubRaw = h.publicKeyRaw, guestPubRaw = g.publicKeyRaw;
  const a = await deriveConnection({ privateKey: h.privateKey, hostPubRaw, guestPubRaw, roomId: randomId(), role: 'h' });
  const b = await deriveConnection({ privateKey: h.privateKey, hostPubRaw, guestPubRaw, roomId: randomId(), role: 'h' });
  assert.notDeepEqual(a.transcriptHash, b.transcriptHash);
  assert.notDeepEqual(a.sas, b.sas);
});

test('streaming Merkle accumulator matches one-shot root for arbitrary chunking', async () => {
  for (const size of [0, 1, 1000, 1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1, 2 * 1024 * 1024 + 12345]) {
    const data = randomBytes(size);
    const oneShot = await computeMerkleRoot(new Blob([data]));
    const acc = new MerkleAccumulator(size);
    for (let off = 0; off < size;) {
      const n = Math.min(size - off, 1 + Math.floor(Math.random() * 40000));
      await acc.update(data.subarray(off, off + n));
      off += n;
    }
    assert.deepEqual(await acc.finalize(), oneShot, `size ${size}`);
  }
  const acc = new MerkleAccumulator(10);
  await acc.update(new Uint8Array(4));
  await assert.rejects(() => acc.finalize());
  await assert.rejects(() => acc.update(new Uint8Array(7)));
  const zero = new MerkleAccumulator(0);
  assert.deepEqual(await zero.finalize(), await computeMerkleRoot(new Blob([])));
  await assert.rejects(() => zero.update(new Uint8Array(1)));
});

test('ProtocolError keeps its machine-readable code', async () => {
  const { ProtocolError } = await import('../src/core/errors.js');
  const err = new ProtocolError('auth_failed');
  assert.equal(err.message, 'auth_failed');
  assert.equal(err.code, 'auth_failed');
  const err2 = new ProtocolError('bad', 'custom_code');
  assert.equal(err2.code, 'custom_code');
});

test('Merkle helpers agree across bytes, Blob streaming and single-call fast path', async () => {
  const data = randomBytes(3 * 1024 * 1024 + 12345);
  const fromBytes = await computeMerkleRootFromBytes(data);
  const fromBlob = await computeMerkleRoot(new Blob([data.subarray(0, 1024 * 1024), data.subarray(1024 * 1024)]));
  const wholeUpdate = new MerkleAccumulator(data.length);
  await wholeUpdate.update(data);
  assert.deepEqual(fromBytes, fromBlob);
  assert.deepEqual(await wholeUpdate.finalize(), fromBytes);
  await assert.rejects(() => computeMerkleRootFromBytes('not bytes'));
  await assert.rejects(() => computeMerkleRoot('not a Blob'));
  const overflow = new MerkleAccumulator(4);
  await assert.rejects(() => overflow.update(new Uint8Array(5)));
});

test('frame decoders prevalidate size and headers before decryption', async () => {
  const { host } = await connectedPair();
  const transportId = randomBytes(16);
  const key = await deriveControlKey(host.masterKey, host.transcriptHash, transportId, 'h2g');
  const oversized = new Uint8Array(65575);
  oversized[0] = 1;
  oversized[1] = 1;
  await assert.rejects(() => decodeControl(key, host.transcriptHash, oversized, 0), /control_frame_length/);
  const short = new Uint8Array(38);
  short[0] = 1;
  short[1] = 1;
  await assert.rejects(() => decodeControl(key, host.transcriptHash, short, 0), /frame_length|control_header/);
  const dataKey = await deriveFileKey(host.masterKey, host.transcriptHash, 1, 0);
  await assert.rejects(() => decodeDataRecord(dataKey, host.transcriptHash, new Uint8Array(100), { fileId: 1, epoch: 0, counter: 0 }), /data_frame/);
  const frame = await encodeDataRecord(dataKey, host.transcriptHash, { fileId: 1, epoch: 0, counter: 0, kind: RECORD_DATA, data: utf8('x') }, fixedPad);
  await assert.rejects(() => decodeDataRecord(dataKey, host.transcriptHash, frame), /data_header/);
});

test('manifest rejects malformed Unicode and overflowing total size', () => {
  const root = rootToB64(randomBytes(32));
  assert.throws(() => validateManifest({ t: 'manifest', rev: 1, files: [{ id: 1, name: 'a\ud800.txt', size: 1, root }] }));
  const max = Number.MAX_SAFE_INTEGER;
  assert.throws(() => validateManifest({ t: 'manifest', rev: 1, files: [
    { id: 1, name: 'a', size: max, root },
    { id: 2, name: 'b', size: 1, root },
  ] }));
  assert.equal(validateManifest({ t: 'manifest', rev: 1, files: [
    { id: 1, name: 'a', size: MAX_FILE_BYTES, root },
  ] }).files[0].size, MAX_FILE_BYTES);
  assert.throws(() => validateManifest({ t: 'manifest', rev: 1, files: [
    { id: 1, name: 'a', size: MAX_FILE_BYTES + 1, root },
  ] }), /manifest_size/);
  // Two files at half the total ceiling fit; one more byte over does not.
  const half = Math.floor(MAX_MANIFEST_BYTES / 2);
  assert.equal(validateManifest({ t: 'manifest', rev: 1, files: [
    { id: 1, name: 'a', size: half, root },
    { id: 2, name: 'b', size: MAX_MANIFEST_BYTES - half, root },
  ] }).files.length, 2);
  assert.throws(() => validateManifest({ t: 'manifest', rev: 1, files: [
    { id: 1, name: 'a', size: MAX_FILE_BYTES, root },
    { id: 2, name: 'b', size: MAX_FILE_BYTES, root },
    { id: 3, name: 'c', size: 1, root },
  ] }), /manifest_size/);
});
