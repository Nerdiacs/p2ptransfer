import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, deriveConnection, deriveFileKey } from '../src/core/crypto.js';
import { randomBytes, randomId, b64uEncode } from '../src/core/encoding.js';
import { encodeDataRecord, RECORD_DATA, RECORD_NOISE } from '../src/core/frames.js';
import { computeMerkleRoot, rootToB64 } from '../src/core/merkle.js';
import {
  MAX_IGNORED_SYNC_CONTROLS, MAX_NEGOTIATION_SIGNALS, MAX_REQUEST_OFFER_SIGNALS,
  MAX_GUEST_CONTROL_OVERHEAD_FRAMES,
} from '../src/core/limits.js';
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
    inboundFrames: 0, inboundBytes: 0, hostControlCount: 0,
    hostSentControls: 0, hostSentControlBytes: 0, guestControlCount: 0, guestControlBytes: 0,
    ignoredSyncControls: 0, sentRecords: 0, fileAttempts: 0, runner: null,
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
    file: { id: 1, size: 9 }, epoch: 0, sent: 9, acked: 0, bytes: 0, ackedBytes: 0,
    recordLengths: Array(9).fill(1), totalRecords: 9, endSent: false, ackCount: 0, waiters: new Set(),
    fileDoneResolved: false, resolveFileDone() {}, cancelled: false,
  };
  t.runner = runner;
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 0, bytes: 0 }), /ack_range/);
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 1, bytes: 1 }), /ack_cadence/);
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 8, bytes: 7 }), /ack_bytes/);
  assert.doesNotThrow(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 8, bytes: 8 }));
  assert.equal(runner.acked, 8);
  assert.equal(runner.bytes, 8);
  assert.throws(() => s._handleFileDone(t, { t: 'file_done', fileId: 1, epoch: 0 }), /file_done_state/);
  assert.throws(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 9, bytes: 9 }), /ack_cadence/);
  runner.endSent = true;
  assert.doesNotThrow(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 9, bytes: 9 }));
  runner.bytes = 9;
  assert.doesNotThrow(() => s._handleFileDone(t, { t: 'file_done', fileId: 1, epoch: 0 }));
});

test('host manifest updates remember ids that were removed from the current snapshot', async () => {
  const s = await hostSession();
  const root = rootToB64(await computeMerkleRoot(new Blob([new Uint8Array([1, 2, 3, 4])])));
  const make = (id, name = `${id}.bin`) => ({ id, name, size: 4, root, blob: new Blob([new Uint8Array([1, 2, 3, 4])]) });
  assert.equal(s.updateFiles({ t: 'manifest', rev: 2, files: [{ id: 1, name: 'a.bin', size: 4, root }, { id: 9, name: '9.bin', size: 4, root }] }, [make(1, 'a.bin'), make(9)]), true);
  assert.equal(s.updateFiles({ t: 'manifest', rev: 3, files: [{ id: 1, name: 'a.bin', size: 4, root }] }, [make(1, 'a.bin')]), true);
  assert.throws(
    () => s.updateFiles({ t: 'manifest', rev: 4, files: [{ id: 1, name: 'a.bin', size: 4, root }, { id: 8, name: '8.bin', size: 4, root }] }, [make(1, 'a.bin'), make(8)]),
    /manifest_reuse/,
  );
});

test('guest rejects replayed transport IDs and out-of-state pause controls', async () => {
  const { guestConn } = await pair('g');
  const s = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const id = b64uEncode(randomBytes(16));
  const t1 = fakeTransport('g');
  t1.transportId = null;
  s.t = t1;
  await assert.rejects(() => s._onHello(t1, `p2ptransfer2:hello:${id}`), /hello_format/);
  await s._onHello(t1, `p2ptransfer3:hello:${id}`);
  const t2 = fakeTransport('g');
  t2.transportId = null;
  s.t = t2;
  await assert.rejects(() => s._onHello(t2, `p2ptransfer3:hello:${id}`), /transport_replay/);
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

test('host bounds ignored sync controls and guest control traffic', async () => {
  const s = await hostSession();
  const t = fakeTransport('h');
  s.t = t;
  s.manifestAccepted = true;
  s.manifest = { t: 'manifest', rev: 1, files: [] };
  s.manifestRev = 1;
  s.guestRev = 1;
  s.pendingUpdate = { rev: 2 };
  for (let i = 0; i < MAX_IGNORED_SYNC_CONTROLS; i += 1) {
    assert.doesNotThrow(() => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 1, bytes: 0 }));
  }
  assert.throws(
    () => s._handleAck(t, { t: 'ack', fileId: 1, epoch: 0, next: 1, bytes: 0 }),
    /control_limit/,
  );

  // Total host-side guest control allowance scales with controls sent, records
  // sent and file attempts, so idle flooding is cut off at the overhead bound.
  const budget = fakeTransport('h');
  for (let i = 0; i < MAX_GUEST_CONTROL_OVERHEAD_FRAMES; i += 1) {
    assert.equal(s._allowGuestControl(budget, 300), true, `frame ${i}`);
  }
  assert.equal(s._allowGuestControl(budget, 300), false);
  budget.sentRecords = 8 * 10;
  budget.fileAttempts = 1;
  for (let i = 0; i < 12; i += 1) assert.equal(s._allowGuestControl(budget, 300), true, `earned frame ${i}`);
  assert.equal(s._allowGuestControl(budget, 300), false);
});

test('each manifest resync gets its own bounded stale-control allowance', async () => {
  const s = await hostSession();
  const t = fakeTransport('h');
  const events = [];
  s.emitFn = (type) => events.push(type);
  s.t = t;
  s.manifestAccepted = true;
  s.guestRev = s.manifest.rev;
  s.guestFiles = new Map([[1, { bytes: 0, epoch: 0, verified: false }]]);
  s._queueControl = async () => true;
  let fileDone = null;
  const runner = {
    file: s.manifest.files[0], cancelled: false, waiters: new Set(),
    resolveFileDone: (ok) => { fileDone = ok; },
  };
  t.runner = runner;

  const ack = { t: 'ack', fileId: 1, epoch: 0, next: 8, bytes: 8 };
  assert.equal(s.updateFiles({ t: 'manifest', rev: 2, files: [] }, []), true);
  assert.equal(t.runner, null);
  assert.equal(runner.cancelled, true);
  assert.equal(fileDone, false);
  assert.equal(events.some((type) => ['fatal', 'ended-local', 'peer-ended'].includes(type)), false);
  for (let i = 0; i < MAX_IGNORED_SYNC_CONTROLS; i += 1) {
    assert.doesNotThrow(() => s._handleAck(t, ack));
  }
  s._handleManifestUpdateOk(t, { t: 'manifest_update_ok', rev: 2, files: [] });

  const data = new Uint8Array([1, 2, 3, 4]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  const entry = { id: 2, name: 'b.bin', size: data.length, root, blob: new Blob([data]) };
  assert.equal(s.updateFiles({
    t: 'manifest', rev: 3, files: [{ id: 2, name: 'b.bin', size: data.length, root }],
  }, [entry]), true);
  assert.equal(t.ignoredSyncControls, 0);
  for (let i = 0; i < MAX_IGNORED_SYNC_CONTROLS; i += 1) {
    assert.doesNotThrow(() => s._handleAck(t, ack));
  }
  s._handleManifestUpdateOk(t, {
    t: 'manifest_update_ok', rev: 3, files: [{ id: 2, verified: false, bytes: 0, epoch: 0 }],
  });
  assert.equal(events.includes('fatal'), false);
  assert.equal(s.ended, false);
});

test('untrusted signaling is rate-limited per type and cannot churn unauth transports', async () => {
  const { hostConn, guestConn } = await pair('h');
  const host = new SecureSession({ role: 'h', connection: hostConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const t = fakeTransport('h');
  t.authenticated = false;
  host.t = t;
  host.signalOnline = true;
  host.peerOnline = true;
  for (let i = 0; i < MAX_REQUEST_OFFER_SIGNALS + 4; i += 1) {
    host.handleSignal({ t: 'request_offer' });
    assert.equal(host.t, t, 'in-progress transport must not be torn down');
  }

  const guest = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  let acceptedOffers = 0;
  guest._acceptOffer = () => { acceptedOffers += 1; };
  for (let i = 0; i < MAX_NEGOTIATION_SIGNALS + 10; i += 1) {
    guest.handleSignal({ t: 'offer', id: 'offer1234', sdp: 'x'.repeat(32) });
  }
  assert.equal(acceptedOffers, MAX_NEGOTIATION_SIGNALS);
});

test('guest flushes staged bytes before acknowledging each record batch', async () => {
  const { guestConn } = await pair('g');
  let releaseFlush;
  const controls = [];
  const root = rootToB64(await computeMerkleRoot(new Blob([new Uint8Array([7])])));
  const s = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const t = fakeTransport('g');
  s.t = t;
  s.manifestState = 'accepted';
  s.manifest = { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a.bin', size: 200000, root }] };
  s.guestFiles = new Map([[1, s._newGuestFileState(s.manifest.files[0])]]);
  s.guestFiles.get(1).requested = true;
  s._queueControl = async (_transport, control) => { controls.push(control); return true; };
  let flushCalls = 0;
  let markFlush;
  const flushStarted = new Promise((resolve) => { markFlush = resolve; });
  s.createFileSink = async () => ({
    async append() {},
    async flush() { flushCalls += 1; markFlush(); await new Promise((resolve) => { releaseFlush = resolve; }); },
    async commit() { return new Blob([]); },
    async discard() {},
  });
  const key = await deriveFileKey(s.masterKey, s.transcriptHash, 1, 0);
  const pad = (length) => new Uint8Array(length);
  for (let counter = 0; counter < 7; counter += 1) {
    const frame = await encodeDataRecord(key, s.transcriptHash, {
      fileId: 1, epoch: 0, counter, kind: counter === 0 ? RECORD_DATA : RECORD_NOISE,
      data: counter === 0 ? new Uint8Array([7]) : new Uint8Array(0),
    }, pad);
    await s._onDataFrame(t, frame);
  }
  const finalFrame = await encodeDataRecord(key, s.transcriptHash, {
    fileId: 1, epoch: 0, counter: 7, kind: RECORD_NOISE, data: new Uint8Array(0),
  }, pad);
  const pending = s._onDataFrame(t, finalFrame);
  await flushStarted;
  assert.equal(flushCalls, 1);
  assert.equal(controls.length, 0, 'no ACK may be queued while the durable flush is pending');
  releaseFlush();
  await pending;
  assert.equal(controls.length, 1);
  assert.equal(controls[0].t, 'ack');
  assert.equal(controls[0].next, 8);
  assert.equal(controls[0].bytes, 1);
});

test('host sends file data only after an explicit file request and prunes requests on removal', async () => {
  const data = new Uint8Array([1, 2, 3, 4]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  const make = (id, name) => ({ id, name, size: data.length, root, blob: new Blob([data]) });
  const { hostConn } = await pair('h');
  const events = [];
  const s = new SecureSession({
    role: 'h', connection: hostConn, iceServers: [], sendSignal: () => true,
    onEvent: (type) => events.push(type), files: [make(1, 'a.bin'), make(2, 'b.bin')],
  });
  const t = fakeTransport('h');
  s.t = t;
  s.manifestAccepted = true;
  s.guestRev = s.manifest.rev;
  s.guestFiles = new Map([
    [1, { bytes: 0, epoch: 0, verified: false }],
    [2, { bytes: 0, epoch: 0, verified: false }],
  ]);
  s._startRunner(t);
  assert.equal(t.runner, null, 'acceptance alone must not start sending');

  s._startRunner = () => { events.push('runner'); };
  s._handleFileRequest(t, { t: 'file_request', fileId: 2 });
  assert.deepEqual(Array.from(s.hostRequested), [2]);
  assert.deepEqual(events, ['file-requested', 'runner']);
  s._handleFileRequest(t, { t: 'file_request', fileId: 2 });
  s._handleFileRequest(t, { t: 'file_request', fileId: 99 });
  assert.deepEqual(Array.from(s.hostRequested), [2]);
  assert.deepEqual(events, ['file-requested', 'runner']);

  assert.equal(s.updateFiles({ t: 'manifest', rev: 2, files: [make(1, 'a.bin')].map(({ id, name, size, root: r }) => ({ id, name, size, root: r })) }, [make(1, 'a.bin')]), true);
  assert.equal(s.hostRequested.has(2), false, 'removed files cannot stay authorized');
});

test('guest marks one file requested and rejects unsolicited data', async () => {
  const data = new Uint8Array([7]);
  const root = rootToB64(await computeMerkleRoot(new Blob([data])));
  const { guestConn } = await pair('g');
  const controls = [];
  const s = new SecureSession({ role: 'g', connection: guestConn, iceServers: [], sendSignal: () => true, onEvent: () => {} });
  const t = fakeTransport('g');
  s.t = t;
  s.manifestState = 'accepted';
  s.manifest = { t: 'manifest', rev: 1, files: [{ id: 1, name: 'a.bin', size: data.length, root }] };
  s.guestFiles = new Map([[1, s._newGuestFileState(s.manifest.files[0])]]);
  s._queueControl = async (_transport, control) => { controls.push(control); return true; };
  const key = await deriveFileKey(s.masterKey, s.transcriptHash, 1, 0);
  const frame = await encodeDataRecord(key, s.transcriptHash, {
    fileId: 1, epoch: 0, counter: 0, kind: RECORD_DATA, data,
  }, (length) => new Uint8Array(length));
  await assert.rejects(() => s._onDataFrame(t, frame), /data_request/);
  assert.equal(s.guestFiles.get(1).bytes, 0);
  assert.equal(s.requestFile(99), false);
  assert.equal(s.requestFile(1), true);
  assert.equal(s.requestFile(1), true);
  assert.deepEqual(controls, [{ t: 'file_request', fileId: 1 }]);
});
