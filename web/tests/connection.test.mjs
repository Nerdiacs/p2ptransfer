import test from 'node:test';
import assert from 'node:assert/strict';
import {
  candidateFamilies, classifySelectedCandidatePair, selectedConnectionInfo, summarizeCandidateStats,
} from '../src/net/connection-path.js';
import {
  CONNECTION_FAILURE, classifyConnectionFailure, connectionFailureKey, connectionPhaseKey,
  normalizeConnectionFailure, normalizeConnectionPhase,
} from '../src/net/connection-diagnostics.js';
import {
  CONNECTION_LOG_PREFIX, formatConnectionLog, logConnectionEvent,
} from '../src/net/connection-log.js';

function stats(records) {
  const map = new Map();
  for (const record of records) map.set(record.id, record);
  return map;
}

const localV4 = { id: 'l4', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.9', port: 4000 };
const remoteV4 = { id: 'r4', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.7', port: 5000 };
const localV6 = { id: 'l6', type: 'local-candidate', candidateType: 'host', address: '2001:db8::1', port: 6000 };
const remoteV6 = { id: 'r6', type: 'remote-candidate', candidateType: 'host', address: '2001:db8::2', port: 7000 };

test('candidate summaries retain only bounded counts and families', () => {
  const summary = summarizeCandidateStats(stats([
    localV4, remoteV4, localV6, remoteV6,
    { id: 'p4', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'succeeded' },
    { id: 'p6', type: 'candidate-pair', localCandidateId: 'l6', remoteCandidateId: 'r6', state: 'failed' },
  ]));
  assert.deepEqual(summary.local.ipv4.srflx, 1);
  assert.deepEqual(summary.local.ipv6.host, 1);
  assert.equal(summary.pairs.total, 2);
  assert.equal(summary.pairs.succeeded, 1);
  assert.equal(summary.pairs.failed, 1);
  assert.equal(summary.pairs.ipv4, 1);
  assert.equal(summary.pairs.ipv6, 1);
  assert.deepEqual(candidateFamilies(summary.local), ['ipv4', 'ipv6']);
  const text = JSON.stringify(summary);
  for (const forbidden of ['203.0.113.9', '198.51.100.7', '2001:db8', 'l4', 'r4', 'candidate']) {
    assert.equal(text.includes(forbidden), false, `summary leaked ${forbidden}`);
  }
});

test('selected connection info reports direct path and family without addresses', () => {
  const data = stats([
    localV4, remoteV4,
    { id: 'p4', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'succeeded', selected: true },
  ]);
  assert.equal(classifySelectedCandidatePair(data), 'direct-nat');
  assert.deepEqual(selectedConnectionInfo(data), { state: 'direct-nat', family: 'ipv4' });
});

test('failure classification distinguishes discovery, family mismatch and blocked direct paths', () => {
  const empty = summarizeCandidateStats(stats([]));
  assert.equal(classifyConnectionFailure('setup', empty), CONNECTION_FAILURE.SETUP);
  assert.equal(classifyConnectionFailure('verify', empty), CONNECTION_FAILURE.VERIFICATION);
  assert.equal(classifyConnectionFailure('lost', empty), CONNECTION_FAILURE.LOST);
  assert.equal(classifyConnectionFailure('connect', empty), CONNECTION_FAILURE.NO_ROUTE);

  const onlyLocal = summarizeCandidateStats(stats([localV4]));
  assert.equal(classifyConnectionFailure('connect', onlyLocal), CONNECTION_FAILURE.NO_ROUTE);

  const mismatched = summarizeCandidateStats(stats([localV4, remoteV6]));
  assert.equal(classifyConnectionFailure('connect', mismatched), CONNECTION_FAILURE.NO_FAMILY);

  const sameFamily = summarizeCandidateStats(stats([localV4, remoteV4]));
  assert.equal(classifyConnectionFailure('connect', sameFamily), CONNECTION_FAILURE.NO_PATH);
});

test('diagnostic keys normalize unknown values to safe UI copy', () => {
  assert.equal(normalizeConnectionPhase('made-up'), 'signaling');
  assert.equal(normalizeConnectionFailure('made-up'), CONNECTION_FAILURE.UNAVAILABLE);
  assert.equal(connectionPhaseKey('checking'), 'app.connectionPhase.checking');
  assert.equal(connectionFailureKey('no-direct-path'), 'app.connectionFailure.noDirectPath');
});

test('console messages log only allowlisted counts and never endpoint data', () => {
  const summary = summarizeCandidateStats(stats([
    localV4, remoteV4, localV6, remoteV6,
    { id: 'p4', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'in-progress' },
  ]));
  const messages = [
    formatConnectionLog({ kind: 'progress', phase: 'signaling', attempt: 1, initiator: 'h' }),
    formatConnectionLog({ kind: 'progress', phase: 'discovering', attempt: 1, initiator: 'h', summary }),
    formatConnectionLog({ kind: 'progress', phase: 'checking', attempt: 1, initiator: 'g', summary }),
    formatConnectionLog({ kind: 'progress', phase: 'verifying', attempt: 1, initiator: 'h' }),
    formatConnectionLog({ kind: 'progress', phase: 'retrying', attempt: 2, initiator: 'g' }),
    formatConnectionLog({ kind: 'connected', attempt: 1, family: 'ipv6' }),
    formatConnectionLog({ kind: 'failed', attempt: 1, reason: 'no-common-family' }),
  ];
  assert.equal(messages.every(Boolean), true);
  assert.ok(messages[0].startsWith(CONNECTION_LOG_PREFIX));
  assert.match(messages[1], /IPv4 srflx=,?1|IPv4 srflx=1/);
  assert.match(messages[2], /pairs=1/);
  assert.match(messages[6], /no-common-family/);
  const all = messages.join('\n');
  for (const forbidden of ['203.0.113.9', '198.51.100.7', '2001:db8', '4000', '5000', 'candidate:', 'sdp', 'ufrag', 'room']) {
    assert.equal(all.includes(forbidden), false, `console output leaked ${forbidden}`);
  }
});

test('console logger uses info except for failures and tolerates broken sinks', () => {
  const calls = [];
  const sink = { info: (line) => calls.push(['info', line]), warn: (line) => calls.push(['warn', line]) };
  logConnectionEvent({ kind: 'progress', phase: 'signaling', attempt: 1, initiator: 'h' }, sink);
  logConnectionEvent({ kind: 'failed', attempt: 1, reason: 'no-direct-path' }, sink);
  assert.deepEqual(calls.map(([level]) => level), ['info', 'warn']);
  assert.doesNotThrow(() => logConnectionEvent({ kind: 'connected', attempt: 1, family: 'ipv4' }, {
    info() { throw new Error('closed console'); },
  }));
});

// Minimal fake WebRTC surface for deterministic offer/grant flow tests.
class FakeDataChannel {
  constructor() { this.readyState = 'connecting'; this.binaryType = ''; }
  send() {}
  close() { this.readyState = 'closed'; }
}

class FakePeerConnection {
  static instances = [];
  constructor() {
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    FakePeerConnection.instances.push(this);
  }
  createDataChannel() { this.dc = new FakeDataChannel(); return this.dc; }
  async createOffer() { return { type: 'offer', sdp: 'v=0 ' + 'o'.repeat(40) }; }
  async createAnswer() { return { type: 'answer', sdp: 'v=0 ' + 'a'.repeat(40) }; }
  async setLocalDescription(description) { this.localDescription = description; }
  async setRemoteDescription(description) { this.remoteDescription = description; }
  async addIceCandidate() {}
  close() { this.connectionState = 'closed'; }
}

async function signalPair() {
  const { generateIdentity, deriveConnection } = await import('../src/core/crypto.js');
  const { randomId } = await import('../src/core/encoding.js');
  const { SecureSession } = await import('../src/protocol/session.js');
  const h = await generateIdentity();
  const g = await generateIdentity();
  const roomId = randomId();
  const hostConn = await deriveConnection({ privateKey: h.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId, role: 'h' });
  const guestConn = await deriveConnection({ privateKey: g.privateKey, hostPubRaw: h.publicKeyRaw, guestPubRaw: g.publicKeyRaw, roomId, role: 'g' });
  const hostEvents = [];
  const guestEvents = [];
  const wire = [];
  let host;
  let guest;
  const deliver = (target, raw) => {
    const message = JSON.parse(raw);
    wire.push(`${message.t}:${JSON.stringify(Object.keys(message).sort())}`);
    target.handleSignal(message);
  };
  host = new SecureSession({
    role: 'h', connection: hostConn, iceServers: [], onEvent: (type, detail) => hostEvents.push({ type, detail }),
    sendSignal: (data) => { deliver(guest, data); return true; }, files: [],
  });
  guest = new SecureSession({
    role: 'g', connection: guestConn, iceServers: [], onEvent: (type, detail) => guestEvents.push({ type, detail }),
    sendSignal: (data) => { deliver(host, data); return true; },
  });
  host.signalOnline = true; host.peerOnline = true;
  guest.signalOnline = true; guest.peerOnline = true;
  return { host, guest, wire, hostEvents, guestEvents };
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('host can grant a guest-created direct offer and still answer as authority', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const { host, guest, wire, hostEvents } = await signalPair();
  try {
    host._requestGuestOffer();
    await flush();
    assert.equal(wire.some((line) => line.startsWith('offer_request:')), true);
    assert.equal(wire.some((line) => line.startsWith('offer:["grant","id","sdp","t"]')), true);
    assert.equal(wire.some((line) => line.startsWith('answer:')), true);
    assert.equal(host.t?.offerer, 'g');
    assert.equal(guest.t?.offerer, 'g');
    assert.equal(host.t?.remoteSet, true);
    assert.equal(guest.t?.remoteSet, true);
    assert.equal(host.pendingGuestGrant, null);
    assert.match(wire.find((line) => line.startsWith('offer:')), /grant/);
    assert.deepEqual(hostEvents.filter((event) => event.type === 'connection-progress').map((event) => event.detail.phase), ['signaling', 'discovering']);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('host rejects unsolicited and replayed guest offers without a matching grant', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const { host, guest } = await signalPair();
  try {
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'grant1234' });
    assert.equal(host.t, null);
    host.pendingGuestGrant = 'grant1234';
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'wrong1234' });
    assert.equal(host.t, null);
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'grant1234' });
    await flush();
    assert.equal(host.t?.offerer, 'g');
    const first = host.t;
    guest._startOffer('g', 'grant1234');
    await flush();
    host.handleSignal({ t: 'offer', id: 'guestoffer2', sdp: 'v=0 ' + 'y'.repeat(40), grant: 'grant1234' });
    assert.equal(host.t, first, 'replayed grant must not replace the attempt');
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('authenticated guest transport ignores forged offer_request grants', async () => {
  const { host, guest } = await signalPair();
  try {
    guest.t = {
      role: 'g', authenticated: true, closed: false, dc: { readyState: 'open' }, pc: { connectionState: 'connected' },
    };
    const before = guest.t;
    guest.handleSignal({ t: 'offer_request', grant: 'grant1234' });
    assert.equal(guest.t, before);
    assert.equal(guest.t.closed, false);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('failed direct attempts emit a safe reason and alternate the next initiator', async () => {
  const { host, guest, hostEvents } = await signalPair();
  try {
    const summary = summarizeCandidateStats(stats([localV4, remoteV6]));
    host.t = {
      role: 'h', offerer: 'h', attempt: 7, closed: false, authenticated: false, remoteSet: true,
      pc: { close() {} }, dc: null, iceSummary: summary,
    };
    host.pendingUpdate = null;
    host.attemptSeq = 7;
    host._transportLost(host.t, 'connect_timeout');
    const failure = hostEvents.find((event) => event.type === 'connection-failure');
    assert.deepEqual(failure.detail, { attempt: 7, reason: 'no-common-family' });
    const retry = hostEvents.filter((event) => event.type === 'connection-progress').at(-1);
    assert.equal(retry.detail.phase, 'retrying');
    assert.equal(retry.detail.initiator, 'g');
    assert.equal(retry.detail.attempt, 8);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('initial connection dialog copy explains phases, retry failures and final outcomes', async () => {
  const { connectionDialogCopy } = await import('../src/app/connection-dialog.js');
  const connecting = connectionDialogCopy({ mode: 'connecting', phase: 'checking', failureKey: null });
  assert.equal(connecting.heading, 'Connecting directly');
  assert.equal(connecting.status, 'Testing direct routes');
  assert.equal(connecting.detail, '');
  const retrying = connectionDialogCopy({
    mode: 'connecting', phase: 'retrying', failureKey: 'app.connectionFailure.noDirectPath',
  });
  assert.equal(retrying.status, 'Trying another direct route');
  assert.match(retrying.detail, /No direct route was found between these networks/);
  const failed = connectionDialogCopy({
    mode: 'failed', phase: 'retrying', failureKey: 'app.connectionFailure.noDirectPath',
    terminalKey: 'app.sessionConnectionLost', vars: {},
  });
  assert.equal(failed.heading, 'Connection could not be established');
  assert.match(failed.status, /No direct route was found between these networks/);
  assert.match(failed.detail, /The connection could not be restored/);
});
