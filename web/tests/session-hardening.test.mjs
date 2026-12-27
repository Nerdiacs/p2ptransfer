import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, deriveConnection } from '../src/core/crypto.js';
import { randomBytes, randomId, b64uEncode } from '../src/core/encoding.js';
import { computeMerkleRoot, rootToB64 } from '../src/core/merkle.js';
import { SecureSession } from '../src/protocol/session.js';

async function pair(role, files = []) {
  const h = await generateIdentity();
  const g = await generateIdentity();
  const roomId = randomId();
  const hostConn = await deriveConnection({ privateKey: h.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId, role: 'h' });
  const guestConn = await deriveConnection({ privateKey: g.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId, role: 'g' });
  return { hostConn, guestConn };
}

function fakeTransport(role = 'h') {
  return {
    role, offerId: 'offer1234', transportId: randomBytes(16), pc: { connectionState: 'connected' },
    dc: { readyState: 'open', send() {} }, closed: false, open: true, cryptoReady: true,
    ctrlSendKey: null, ctrlRecvKey: null, sendCounter: 0, recvCounter: 0,
    txChain: Promise.resolve(true), rxChain: Promise.resolve(), ownAuth: true, peerAuth: true,
    authenticated: true, authQueued: true, candidateBuffer: [], localSignaled: true,
    pendingRemoteCandidates: [], answerApplying: false, remoteSet: true,
    offerTimer: null, disconnectTimer: null, pathTimer: null, authTimer: null,
    inboundFrames: 0, inboundBytes: 0, hostControlCount: 0, runner: null,
  };
}

async function hostSession() {
  const data = new Uint8Array([1, 2, 3, 4]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  const { hostConn } = await pair('h');
  return new SecureSession({
    role: 'h', connection: hostConn, iceServers: [], sendSignal: () => true, onEvent: () => {},
    files: [{ id: 1, name: 'a.bin', size: data.length, root, blob: new Blob([data]) }],
  });
}

test('host awaits a verified file before completion and keeps completion idempotent', async () => {
  const events = [];
  const { hostConn } = await pair('h');
  const s = new SecureSession({
    role: 'h', connection: hostConn, iceServers: [], sendSignal: () => true,
    onEvent: (type) => events.push(type), files: [],
  });
  s.t = fakeTransport('h');
  s.manifestAccepted = true;
  s.guestRev = s.manifest.rev;
  s.guestFiles = new Map();
  assert.equal(s._maybeMarkComplete(), false);
  assert.equal(s.completed, false);
  assert.deepEqual(events, []);

  const data = new Uint8Array([1, 2]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  s.manifest = { t: 'manifest', rev: 2, files: [{ id: 1, name: 'a.bin', size: data.length, root }] };
  s.guestRev = 2;
  s.guestFiles = new Map([[1, { bytes: 0, epoch: 0, verified: false }]]);
  assert.equal(s._completeSyncedIfDone(), false);
  assert.equal(s.completed, false);
  assert.equal(events.includes('complete'), false);

  // A claimed verified state alone cannot complete a session that never delivered a file.
  s.guestFiles.set(1, { bytes: data.length, epoch: 0, verified: true });
  assert.equal(s._maybeMarkComplete(), false);
  s.everVerifiedFile = true;
  assert.equal(s._maybeMarkComplete(), true);
  assert.equal(s.completed, true);
  assert.deepEqual(events.filter((type) => type === 'complete'), ['complete']);
  assert.equal(s._maybeMarkComplete(), true);
  assert.equal(events.filter((type) => type === 'complete').length, 1);

  // Removing already delivered files does not undo a completed session.
  s.manifest = { t: 'manifest', rev: 3, files: [] };
  s.guestRev = 3;
  s.guestFiles = new Map();
  assert.equal(s._completeSyncedIfDone(), true);
  assert.equal(s.completed, true);
  assert.equal(events.filter((type) => type === 'complete').length, 1);
});

test('guest completes only after a file verifies and reopens on additions', async () => {
  const events = [];
  const { guestConn } = await pair('g');
  const s = new SecureSession({
    role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true,
    onEvent: (type) => events.push(type),
  });
  const t = fakeTransport('g');
  s.t = t;
  s._queueControl = async () => true;
  const data = new Uint8Array([1, 2]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  const file = (id, name) => ({ id, name, size: data.length, root });
  const completeCount = () => events.filter((type) => type === 'complete').length;

  await s._handleManifest(t, { t: 'manifest', rev: 1, files: [] });
  assert.equal(s.acceptManifest(), true);
  assert.equal(s.completed, false);

  // Adding and then removing an unverified file never completes an empty session.
  await s._handleManifestUpdate(t, { t: 'manifest_update', rev: 2, files: [file(1, 'a.bin')] });
  assert.equal(s.completed, false);
  await s._handleManifestUpdate(t, { t: 'manifest_update', rev: 3, files: [] });
  assert.equal(s.completed, false);
  assert.equal(completeCount(), 0);

  // A real verified file completes; removing a later unverified addition re-completes.
  await s._handleManifestUpdate(t, { t: 'manifest_update', rev: 4, files: [file(2, 'b.bin')] });
  const state = s.guestFiles.get(2);
  state.verified = true;
  state.bytes = data.length;
  state.blob = new Blob([data]);
  s._announceGuestFile(s.manifest.files[0], state);
  assert.equal(s.completed, true);
  assert.equal(completeCount(), 1);

  await s._handleManifestUpdate(t, { t: 'manifest_update', rev: 5, files: [file(2, 'b.bin'), file(3, 'c.bin')] });
  assert.equal(s.completed, false);
  await s._handleManifestUpdate(t, { t: 'manifest_update', rev: 6, files: [file(2, 'b.bin')] });
  assert.equal(s.completed, true);
  assert.equal(completeCount(), 2);
});

test('host rejects resume reset after acceptance and epoch reuse', async () => {
  const s = await hostSession();
  const t = fakeTransport();
  s.t = t;
  s.manifestAccepted = true;
  s.everAcceptedManifest = true;
  assert.throws(() => s._handleResumeState(t, { t: 'resume_state', accepted: false, rev: 0, files: [] }), /resume_reset/);
  s._hostLedger(1, 4).maxEpoch = 0;
  assert.throws(() => s._handleResumeState(t, {
    t: 'resume_state', accepted: true, rev: 1,
    files: [{ id: 1, verified: false, bytes: 0, epoch: 0 }],
  }), /resume_epoch/);
  // A strictly newer epoch is accepted by the ledger check.
  assert.doesNotThrow(() => s._validateLedgerEntries([{ id: 1, verified: false, bytes: 0, epoch: 1 }]));
});

test('host ACK and file_done validation is strict and stateful', async () => {
  const s = await hostSession();
  const t = fakeTransport();
  s.t = t;
  const runner = {
    file: { id: 1, size: 3 }, epoch: 0, sent: 2, acked: 0, bytes: 0, ackedBytes: 0,
    recordLengths: [2, 1], totalRecords: 2, endSent: false, ackCount: 0, waiters: new Set(),
    fileDoneResolved: false, resolveFileDone() {}, cancelled: false,
  };
  t.runner = runner;
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 0, bytes: 0 }), /ack_range/);
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 1, bytes: 1 }), /ack_bytes/);
  assert.doesNotThrow(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 1, bytes: 2 }));
  assert.equal(runner.acked, 1);
  assert.equal(runner.bytes, 2);
  assert.throws(() => s._handleFileDone(t, { t: 'file_done', fileId: 1, epoch: 0 }), /file_done_state/);
  assert.doesNotThrow(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 2, bytes: 3 }));
  runner.endSent = true;
  runner.bytes = 3;
  assert.doesNotThrow(() => s._handleFileDone(t, { t: 'file_done', fileId: 1, epoch: 0 }));
});

test('guest rejects replayed transport IDs and out-of-state pause controls', async () => {
  const { guestConn } = await pair('g');
  const s = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const id = b64uEncode(randomBytes(16));
  const t1 = fakeTransport('g');
  t1.transportId = null;
  s.t = t1;
  await s._onHello(t1, `p2ptransfer2:hello:${id}`);
  const t2 = fakeTransport('g');
  t2.transportId = null;
  s.t = t2;
  await assert.rejects(() => s._onHello(t2, `p2ptransfer2:hello:${id}`), /transport_replay/);
  const t3 = fakeTransport('g');
  s.t = t3;
  await assert.rejects(() => s._dispatchControl(t3, { t: 'resume_please' }), /resume_state/);
  await assert.rejects(() => s._dispatchControl(t3, { t: 'paused' }), /paused_state/);
});

test('untrusted signaling cannot replace a healthy authenticated transport', async () => {
  const { hostConn, guestConn } = await pair('h');
  const guest = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const gt = fakeTransport('g');
  guest.t = gt;
  guest._acceptOffer({ t: 'offer', id: 'offer1234', sdp: 'x'.repeat(32) });
  assert.equal(guest.t, gt);
  const host = new SecureSession({ role: 'h', connection: hostConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const ht = fakeTransport('h');
  host.t = ht;
  host.handleSignal({ t: 'request_offer' });
  assert.equal(host.t, ht);
});
