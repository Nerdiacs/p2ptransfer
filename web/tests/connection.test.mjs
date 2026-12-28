import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyPairSummary, selectedConnectionInfo, summarizePairStats,
} from '../src/net/connection-path.js';
import {
  candidateFamilies, createCandidateExchange, createCandidateTracker, recordCandidateText,
  recordSdpCandidates, rejectRemoteCandidate, snapshotCandidateExchange, snapshotCandidateSide,
  summarizeCandidate, summarizeSdpCandidates,
} from '../src/net/ice-candidates.js';
import {
  CONNECTION_FAILURE, classifyConnectionFailure, connectionFailureKey, connectionPhaseKey,
  normalizeConnectionFailure, normalizeConnectionPhase, normalizeConnectionTrigger,
} from '../src/net/connection-diagnostics.js';
import {
  CONNECTION_LOG_PREFIX, formatConnectionLog, logConnectionEvent,
} from '../src/net/connection-log.js';
import {
  createSignalingDiagnostics, diffSignalingDiagnostics, parseInboundSignal,
  recordInboundSignalDropped, recordRelayError, sendTrackedSignal, snapshotSignalingDiagnostics,
} from '../src/net/signaling-diagnostics.js';
import { CONNECTION_LIMITS } from '../src/net/retry.js';

function stats(records) {
  const map = new Map();
  for (const record of records) map.set(record.id, record);
  return map;
}

function summaryFromLines(localLines, remoteLines, statsRecords = []) {
  const local = createCandidateTracker();
  const remote = createCandidateTracker();
  for (const line of localLines) recordCandidateText(local, line);
  for (const line of remoteLines) recordCandidateText(remote, line);
  return {
    local: snapshotCandidateSide(local.summary),
    remote: snapshotCandidateSide(remote.summary),
    pairs: summarizePairStats(stats(statsRecords)),
  };
}

const localV4Line = 'candidate:1 1 udp 2122260223 203.0.113.9 4000 typ srflx raddr 192.0.2.1 rport 4000';
const remoteV4Line = 'candidate:2 1 udp 2122260223 198.51.100.7 5000 typ srflx raddr 192.0.2.2 rport 5000';
const localV6Line = 'candidate:3 1 udp 2122260223 2001:db8::1 6000 typ host';
const remoteV6Line = 'candidate:4 1 udp 2122260223 2001:db8::2 7000 typ host';
const mdnsLine = 'candidate:5 1 udp 2122260223 1a2b3c.local 8000 typ host';
const localV4 = { id: 'l4', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.9', port: 4000 };
const remoteV4 = { id: 'r4', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.7', port: 5000 };
const localV6 = { id: 'l6', type: 'local-candidate', candidateType: 'host', address: '2001:db8::1', port: 6000 };
const remoteV6 = { id: 'r6', type: 'remote-candidate', candidateType: 'host', address: '2001:db8::2', port: 7000 };

test('candidate tracking keeps only bounded categories and deduplicates SDP and trickle', () => {
  const tracker = createCandidateTracker();
  assert.equal(recordCandidateText(tracker, localV4Line), true);
  assert.equal(recordCandidateText(tracker, localV4Line), false, 'duplicate trickle is ignored');
  assert.equal(recordSdpCandidates(tracker, `v=0\r\na=${localV4Line}\r\na=${localV6Line}\r\na=${mdnsLine}\r\n`), 2);
  const summary = snapshotCandidateSide(tracker.summary);
  assert.equal(summary.ipv4.srflx, 1);
  assert.equal(summary.ipv6.host, 1);
  assert.equal(summary.unknown.host, 1);
  assert.deepEqual(candidateFamilies(summary), ['ipv4', 'ipv6', 'unknown']);
  const text = JSON.stringify(summary);
  for (const forbidden of ['203.0.113.9', '198.51.100.7', '2001:db8', '1a2b3c.local', 'candidate', '4000', 'ufrag']) {
    assert.equal(text.includes(forbidden), false, `summary leaked ${forbidden}`);
  }
  assert.deepEqual(summarizeCandidate('not-a-candidate'), null);
  assert.deepEqual(summarizeSdpCandidates(`v=0\r\na=${remoteV6Line}\r\na=${remoteV6Line}\r\n`).length, 1);
});

test('pair statistics remain useful when candidate reports are missing or masked', () => {
  const data = stats([
    { id: 'p1', type: 'candidate-pair', localCandidateId: 'missing-l', remoteCandidateId: 'missing-r', state: 'succeeded', selected: true },
    { id: 'p2', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'failed' },
    localV4, remoteV4,
  ]);
  const pairs = summarizePairStats(data);
  assert.equal(pairs.total, 2);
  assert.equal(pairs.succeeded, 1);
  assert.equal(pairs.failed, 1);
  assert.equal(pairs.ipv4, 1);
  assert.equal(pairs.unknown, 1);
  assert.equal(emptyPairSummary().total, 0);
});

test('selected connection info reports direct path and family without addresses', () => {
  const data = stats([
    localV4, remoteV4,
    { id: 'p4', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'succeeded', selected: true },
  ]);
  assert.deepEqual(selectedConnectionInfo(data), { state: 'direct-nat', family: 'ipv4' });
});

test('failure classification uses tracked candidates rather than optional statistics', () => {
  const empty = summaryFromLines([], []);
  assert.equal(classifyConnectionFailure('setup', empty), CONNECTION_FAILURE.SETUP);
  assert.equal(classifyConnectionFailure('verify', empty), CONNECTION_FAILURE.VERIFICATION);
  assert.equal(classifyConnectionFailure('lost', empty), CONNECTION_FAILURE.LOST);
  assert.equal(classifyConnectionFailure('connect', empty), CONNECTION_FAILURE.NO_ROUTE);

  const onlyLocal = summaryFromLines([localV4Line], []);
  assert.equal(classifyConnectionFailure('connect', onlyLocal), CONNECTION_FAILURE.NO_ROUTE);

  const mismatched = summaryFromLines([localV4Line], [remoteV6Line]);
  assert.equal(classifyConnectionFailure('connect', mismatched), CONNECTION_FAILURE.NO_FAMILY);

  const sameFamily = summaryFromLines([localV4Line], [remoteV4Line]);
  assert.equal(classifyConnectionFailure('connect', sameFamily), CONNECTION_FAILURE.NO_PATH);

  // Masked host candidates must not produce a false family-mismatch claim.
  const masked = summaryFromLines([mdnsLine], [remoteV4Line]);
  assert.equal(classifyConnectionFailure('connect', masked), CONNECTION_FAILURE.NO_PATH);

  // A succeeded pair with incomplete getStats candidate reports is still a
  // real path, not "no route candidates".
  const noStatsCandidateReports = summaryFromLines(
    [localV4Line], [remoteV4Line],
    [{ id: 'p1', type: 'candidate-pair', localCandidateId: 'x', remoteCandidateId: 'y', state: 'failed' }],
  );
  assert.equal(classifyConnectionFailure('connect', noStatsCandidateReports), CONNECTION_FAILURE.NO_PATH);

  const invalidSignals = summaryFromLines([localV4Line], []);
  invalidSignals.exchange = { remote: { signalsReceived: 2, signalsAccepted: 0, sdpCandidates: 0, signalsApplied: 0, rejected: { addFailed: 0 } } };
  assert.equal(classifyConnectionFailure('connect', invalidSignals), CONNECTION_FAILURE.SETUP);

  const applicationFailure = summaryFromLines([localV4Line], [remoteV4Line]);
  applicationFailure.exchange = {
    remote: { signalsReceived: 1, signalsAccepted: 1, sdpCandidates: 0, signalsApplied: 0, rejected: { addFailed: 1 } },
  };
  assert.equal(classifyConnectionFailure('connect', applicationFailure), CONNECTION_FAILURE.APPLICATION);
});

test('candidate exchange counters stay bounded and expose only fixed rejection reasons', () => {
  const exchange = createCandidateExchange();
  exchange.local.generated = 2;
  exchange.local.signalsQueued = 2;
  exchange.local.signalsSent = 1;
  exchange.local.signalsFailed = 1;
  exchange.remote.signalsReceived = 3;
  exchange.remote.signalsAccepted = 2;
  assert.equal(rejectRemoteCandidate(exchange, 'addFailed'), true);
  assert.equal(rejectRemoteCandidate(exchange, 'not-a-reason'), false);
  const snapshot = snapshotCandidateExchange(exchange);
  assert.equal(snapshot.remote.rejected.addFailed, 1);
  assert.equal(snapshot.remote.addFailureReported, undefined);
  assert.equal(snapshot.local.signalsSent, 1);
  assert.equal(JSON.stringify(snapshot).includes('203.0.113.9'), false);
});

test('signaling boundary counters stay safe and classify local drops and relay errors', () => {
  const diagnostics = createSignalingDiagnostics();
  assert.equal(sendTrackedSignal(diagnostics, '{"t":"offer"}', 1024, () => true), true);
  assert.equal(sendTrackedSignal(diagnostics, '{"t":"ice","candidate":"secret"}', 1024, () => true), true);
  assert.equal(sendTrackedSignal(diagnostics, '{"t":"ice"}', 1024, () => false), false);
  assert.equal(sendTrackedSignal(diagnostics, '{"t":"ice"}', 4, () => { throw new Error('must not send'); }), false);
  assert.ok(parseInboundSignal(diagnostics, '{"t":"answer"}', 1024));
  assert.equal(parseInboundSignal(diagnostics, 'not-json', 1024), null);
  assert.equal(parseInboundSignal(diagnostics, '{"t":"unknown"}', 1024), null);
  assert.equal(parseInboundSignal(diagnostics, '', 1024), null);
  recordInboundSignalDropped(diagnostics, 'noSession');
  recordRelayError(diagnostics, 'peer_busy');
  recordRelayError(diagnostics, 'unexpected');
  const snapshot = snapshotSignalingDiagnostics(diagnostics);
  assert.equal(snapshot.outbound.submitted, 2);
  assert.equal(snapshot.outbound.failed, 2);
  assert.equal(snapshot.outbound.byType.ice, 3);
  assert.equal(snapshot.inbound.frames, 4);
  assert.equal(snapshot.inbound.parsed, 2);
  assert.equal(snapshot.inbound.dropped.parseFailed, 1);
  assert.equal(snapshot.inbound.dropped.invalidType, 1);
  assert.equal(snapshot.inbound.dropped.malformedOuter, 1);
  assert.equal(snapshot.inbound.dropped.noSession, 1);
  assert.equal(snapshot.relayErrors.peerBusy, 1);
  assert.equal(snapshot.relayErrors.other, 1);
  assert.equal(JSON.stringify(snapshot).includes('secret'), false);
  const baseline = snapshotSignalingDiagnostics(diagnostics);
  sendTrackedSignal(diagnostics, '{"t":"answer"}', 1024, () => true);
  recordRelayError(diagnostics, 'peer_offline');
  const delta = diffSignalingDiagnostics(diagnostics, baseline);
  assert.equal(delta.outbound.submitted, 1);
  assert.equal(delta.outbound.failed, 0);
  assert.equal(delta.outbound.byType.answer, 1);
  assert.equal(delta.relayErrors.peerOffline, 1);
  assert.equal(delta.inbound.frames, 0);
});

test('diagnostic keys and triggers normalize unknown values to safe copy', () => {
  assert.equal(normalizeConnectionPhase('made-up'), 'signaling');
  assert.equal(normalizeConnectionFailure('made-up'), CONNECTION_FAILURE.UNAVAILABLE);
  assert.equal(connectionPhaseKey('checking'), 'app.connectionPhase.checking');
  assert.equal(connectionFailureKey('no-direct-path'), 'app.connectionFailure.noDirectPath');
  assert.equal(normalizeConnectionTrigger('channel_closed'), 'channel-closed');
  assert.equal(normalizeConnectionTrigger('made-up'), 'unknown');
});

test('console messages include local role and never endpoint data', () => {
  const summary = summaryFromLines(
    [localV4Line, localV6Line], [remoteV4Line, mdnsLine],
    [{ id: 'p4', type: 'candidate-pair', localCandidateId: 'l4', remoteCandidateId: 'r4', state: 'in-progress' }],
  );
  const messages = [
    formatConnectionLog({ kind: 'progress', role: 'g', phase: 'signaling', attempt: 1, initiator: 'h' }),
    formatConnectionLog({ kind: 'progress', role: 'g', phase: 'discovering', attempt: 1, initiator: 'h', summary }),
    formatConnectionLog({ kind: 'progress', role: 'h', phase: 'checking', attempt: 1, initiator: 'g', summary }),
    formatConnectionLog({ kind: 'progress', role: 'h', phase: 'verifying', attempt: 1, initiator: 'h' }),
    formatConnectionLog({ kind: 'progress', role: 'h', phase: 'retrying', attempt: 2, initiator: 'g' }),
    formatConnectionLog({ kind: 'trace', role: 'h', code: 'grant-sent', attempt: 2, initiator: 'g' }),
    formatConnectionLog({ kind: 'trace', role: 'h', code: 'retry-scheduled', attempt: 3, initiator: 'h' }),
    formatConnectionLog({ kind: 'connected', role: 'g', attempt: 1, family: 'ipv6' }),
    formatConnectionLog({ kind: 'connected', role: 'g', attempt: 1, family: 'unknown' }),
    formatConnectionLog({
      kind: 'failed', role: 'h', attempt: 1, reason: 'no-common-family', trigger: 'connect_timeout',
      exchange: {
        local: { generated: 2, signalsQueued: 2, signalsSent: 2, signalsFailed: 0 },
        remote: { signalsReceived: 2, signalsAccepted: 2, signalsQueued: 0, signalsFlushed: 0, signalsApplied: 2, sdpCandidates: 0, rejected: {} },
      },
      signaling: {
        outbound: { submitted: 2, failed: 0, byType: { offer: 1, ice: 1 } },
        inbound: { frames: 2, parsed: 2, byType: { answer: 1, ice: 1 }, dropped: { parseFailed: 0 } },
        relayErrors: { peerBusy: 0 },
      },
    }),
  ];
  assert.equal(messages.every(Boolean), true);
  assert.ok(messages[0].startsWith(`${CONNECTION_LOG_PREFIX} guest:`));
  assert.match(messages[1], /IPv4 srflx=1/);
  assert.ok(messages[2].startsWith(`${CONNECTION_LOG_PREFIX} host:`));
  assert.match(messages[2], /pairs=1/);
  assert.match(messages[8], /address family unavailable/);
  assert.match(messages[9], /trigger connect-timeout/);
  assert.match(messages[9], /exchange - local generated=2/);
  assert.match(messages[9], /signals - out submitted=2/);
  const all = messages.join('\n');
  for (const forbidden of ['203.0.113.9', '198.51.100.7', '2001:db8', '1a2b3c.local', '4000', '5000', 'candidate:', 'sdp', 'ufrag', 'room']) {
    assert.equal(all.includes(forbidden), false, `console output leaked ${forbidden}`);
  }
});

test('console logger uses info except for failures and tolerates broken sinks', () => {
  const calls = [];
  const sink = { info: (line) => calls.push(['info', line]), warn: (line) => calls.push(['warn', line]) };
  logConnectionEvent({ kind: 'progress', role: 'h', phase: 'signaling', attempt: 1, initiator: 'h' }, sink);
  logConnectionEvent({ kind: 'failed', role: 'h', attempt: 1, reason: 'no-direct-path', trigger: 'channel_closed' }, sink);
  assert.deepEqual(calls.map(([level]) => level), ['info', 'warn']);
  assert.doesNotThrow(() => logConnectionEvent({ kind: 'connected', role: 'g', attempt: 1, family: 'ipv4' }, {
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
  const { SIGNAL_CAPABILITY_VERSION } = await import('../src/net/signal-version.js');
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
  host.peerCapabilityVersion = SIGNAL_CAPABILITY_VERSION;
  guest.peerCapabilityVersion = SIGNAL_CAPABILITY_VERSION;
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
    assert.equal(wire.some((line) => line.startsWith('offer:["cap","grant","id","sdp","t"]')), true);
    assert.equal(wire.some((line) => line.startsWith('answer:')), true);
    assert.equal(host.t?.offerer, 'g');
    assert.equal(guest.t?.offerer, 'g');
    assert.equal(host.t?.remoteSet, true);
    assert.equal(guest.t?.remoteSet, true);
    assert.equal(host.pendingGuestGrant, null);
    assert.match(wire.find((line) => line.startsWith('offer:')), /grant/);
    assert.deepEqual(hostEvents.filter((event) => event.type === 'connection-progress').map((event) => event.detail.phase), ['signaling', 'discovering']);
    assert.ok(hostEvents.some((event) => event.type === 'connection-trace' && event.detail.code === 'grant-accepted'));
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

class GatheringPeerConnection {
  static instances = [];
  constructor() {
    this.connectionState = 'new';
    this.iceGatheringState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    GatheringPeerConnection.instances.push(this);
  }
  createDataChannel() { this.dc = new FakeDataChannel(); return this.dc; }
  async createOffer() { return { type: 'offer', sdp: 'v=0 base-offer' }; }
  async createAnswer() { return { type: 'answer', sdp: 'v=0 base-answer' }; }
  async setLocalDescription(description) { this.localDescription = { ...description }; this.iceGatheringState = 'gathering'; }
  async setRemoteDescription(description) { this.remoteDescription = description; }
  async addIceCandidate() {}
  addLocalCandidate(line) {
    if (!this.localDescription) return;
    this.localDescription.sdp += `\r\na=${line}`;
    this.onicecandidate?.({ candidate: { candidate: line, toJSON: () => ({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 }) } });
  }
  completeGathering() { this.iceGatheringState = 'complete'; this.onicegatheringstatechange?.(); }
  close() { this.connectionState = 'closed'; }
}

test('offers wait for gathering and carry candidates in SDP before trickle', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = GatheringPeerConnection;
  GatheringPeerConnection.instances = [];
  const { host, guest } = await signalPair();
  const signals = [];
  try {
    host.sendSignalFn = (data) => { signals.push(JSON.parse(data)); return true; };
    host._startOffer('h');
    await flush();
    const pc = GatheringPeerConnection.instances.at(-1);
    assert.ok(pc);
    assert.equal(signals.length, 0, 'offer must wait for bounded gathering');
    pc.addLocalCandidate(localV4Line);
    pc.completeGathering();
    await flush();
    assert.equal(signals[0].t, 'offer');
    assert.match(signals[0].sdp, /a=candidate:/);
    assert.ok(signals.some((signal) => signal.t === 'ice'));
    assert.equal(host.t.exchange.local.generated, 1);
    assert.equal(host.t.exchange.local.signalsSent, 1);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('answers also wait for gathering and carry candidates in SDP', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = GatheringPeerConnection;
  GatheringPeerConnection.instances = [];
  const { host, guest } = await signalPair();
  const guestSignals = [];
  try {
    guest.sendSignalFn = (data) => { guestSignals.push(JSON.parse(data)); return true; };
    host._startOffer('h');
    await flush();
    const hostPc = host.t.pc;
    hostPc.addLocalCandidate(localV4Line);
    hostPc.completeGathering();
    await flush();
    assert.ok(guest.t?.pc);
    assert.equal(guestSignals.length, 0, 'answer waits for guest gathering');
    guest.t.pc.addLocalCandidate(remoteV4Line);
    guest.t.pc.completeGathering();
    await flush();
    assert.equal(guestSignals[0].t, 'answer');
    assert.match(guestSignals[0].sdp, /a=candidate:/);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('gathering wait is bounded and falls back to partial SDP plus trickle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = GatheringPeerConnection;
  GatheringPeerConnection.instances = [];
  const { host, guest } = await signalPair();
  const signals = [];
  try {
    host.sendSignalFn = (data) => { signals.push(JSON.parse(data)); return true; };
    host._startOffer('h');
    await flush();
    assert.equal(signals.length, 0);
    t.mock.timers.tick(CONNECTION_LIMITS.gatherTimeoutMs);
    await flush();
    assert.equal(signals[0].t, 'offer');
    assert.doesNotMatch(signals[0].sdp, /a=candidate:/);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

class StaleSdpPeerConnection extends GatheringPeerConnection {
  addLocalCandidate(line) {
    this.onicecandidate?.({ candidate: { candidate: line, toJSON: () => ({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 }) } });
  }
}

test('signaled SDP is built from gathered candidates when localDescription never updates', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = StaleSdpPeerConnection;
  GatheringPeerConnection.instances = [];
  const { host, guest } = await signalPair();
  const signals = [];
  try {
    host.sendSignalFn = (data) => { signals.push(JSON.parse(data)); return true; };
    host._startOffer('h');
    await flush();
    const pc = GatheringPeerConnection.instances.at(-1);
    pc.addLocalCandidate(localV4Line);
    pc.completeGathering();
    await flush();
    assert.equal(signals[0].t, 'offer');
    assert.doesNotMatch(pc.localDescription.sdp, /a=candidate:/, 'the browser SDP stayed stale');
    assert.match(signals[0].sdp, /a=candidate:/, 'signaled SDP includes the gathered candidate');
    assert.equal(signals[0].cap, 1);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('capability handshake gates negotiation until both peers identify the new flow', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const { host, guest, wire } = await signalPair();
  try {
    host.peerCapabilityVersion = 0; guest.peerCapabilityVersion = 0;
    host.capabilitySent = false; guest.capabilitySent = false;
    host.noteSignal(true, true);
    assert.equal(host.t, null, 'host waits for the guest capability');
    assert.equal(guest.peerCapabilityVersion, 1);
    guest.noteSignal(true, true);
    await flush();
    assert.ok(wire.some((line) => line.startsWith('cap:')));
    assert.ok(host.t, 'host starts negotiation once both capabilities match');
    assert.equal(guest.peerCapabilityVersion, 1);
  } finally {
    host.dispose();
    guest.dispose();
    globalThis.RTCPeerConnection = previous;
  }
});

test('missing peer capability fails clearly instead of waiting for ICE timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, guest, hostEvents } = await signalPair();
  try {
    host.peerCapabilityVersion = 0;
    host.capabilitySent = false;
    host.sendSignalFn = () => true; // no peer response
    host.noteSignal(true, true);
    assert.equal(host.t, null);
    assert.ok(host.capabilityTimer);
    t.mock.timers.tick(CONNECTION_LIMITS.capabilityTimeoutMs);
    const failure = hostEvents.find((event) => event.type === 'connection-failure');
    assert.deepEqual(failure.detail, {
      attempt: 1, reason: 'incompatible-peer', trigger: 'capability-mismatch',
    });
    assert.equal(host.capabilityRejected, true);
    host.handleSignal({ t: 'cap', v: 1 });
    assert.equal(host.peerCapabilityVersion, 0, 'rejected peers cannot resume without reload');
    assert.equal(host.t, null);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('host rejects unsolicited and replayed guest offers without a matching grant', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const { host, guest } = await signalPair();
  try {
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'grant1234', cap: 1 });
    assert.equal(host.t, null);
    host.pendingGuestGrant = 'grant1234';
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'wrong1234', cap: 1 });
    assert.equal(host.t, null);
    host.handleSignal({ t: 'offer', id: 'guestoffer1', sdp: 'v=0 ' + 'x'.repeat(40), grant: 'grant1234', cap: 1 });
    await flush();
    assert.equal(host.t?.offerer, 'g');
    const first = host.t;
    guest._startOffer('g', 'grant1234');
    await flush();
    host.handleSignal({ t: 'offer', id: 'guestoffer2', sdp: 'v=0 ' + 'y'.repeat(40), grant: 'grant1234', cap: 1 });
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

test('session summaries combine tracked candidates with pair states even when stats omit candidates', async () => {
  const { host, guest } = await signalPair();
  try {
    const t = host._newTransport('h', 'offer1234', null, {}, 'h');
    host.t = t;
    host._noteLocalSdp(t, `v=0\r\na=${localV4Line}\r\n`);
    host._noteRemoteSdp(t, `v=0\r\na=${remoteV4Line}\r\n`);
    host._noteLocalCandidate(t, localV4Line);
    host._noteRemoteCandidate(t, remoteV4Line);
    assert.equal(t.iceSummary.local.ipv4.srflx, 1);
    assert.equal(t.iceSummary.remote.ipv4.srflx, 1);
    t.pairStats = summarizePairStats(stats([
      { id: 'p', type: 'candidate-pair', localCandidateId: 'missing', remoteCandidateId: 'missing', state: 'failed' },
    ]));
    host._updateConnectionSummary(t);
    assert.equal(classifyConnectionFailure('connect', t.iceSummary), CONNECTION_FAILURE.NO_PATH);
    assert.equal(JSON.stringify(t.iceSummary).includes('203.0.113.9'), false);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('received candidates stay observed when browser application rejects them', async () => {
  const { host, guest, hostEvents } = await signalPair();
  try {
    const pc = { close() {}, addIceCandidate: async () => { throw new Error('private browser detail'); } };
    const t = host._newTransport('h', 'offer1234', null, pc, 'h');
    host.t = t;
    host._noteLocalCandidate(t, localV4Line);
    t.remoteSet = true;
    host._acceptRemoteCandidate({
      t: 'ice', id: 'offer1234', r: 'g',
      c: { candidate: remoteV4Line, sdpMid: '0', sdpMLineIndex: 0 },
    });
    await flush();
    assert.equal(t.exchange.remote.signalsReceived, 1);
    assert.equal(t.exchange.remote.signalsAccepted, 1);
    assert.equal(t.exchange.remote.signalsApplied, 0);
    assert.equal(t.exchange.remote.rejected.addFailed, 1);
    assert.equal(t.iceSummary.remote.ipv4.srflx, 1, 'received candidates remain observed');
    assert.equal(classifyConnectionFailure('connect', t.iceSummary), CONNECTION_FAILURE.APPLICATION);
    const trace = hostEvents.find((event) => event.type === 'connection-trace' && event.detail.code === 'remote-candidate-add-failed');
    assert.ok(trace);
    const serialized = JSON.stringify(hostEvents);
    assert.equal(serialized.includes('203.0.113.9'), false);
    assert.equal(serialized.includes('private browser detail'), false);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('local candidate signal failures update exchange counters before transport loss', async () => {
  const { host, guest, hostEvents } = await signalPair();
  try {
    host.sendSignalFn = () => false;
    const t = host._newTransport('h', 'offer1234', null, { close() {} }, 'h');
    host.t = t;
    t.localSignaled = true;
    host._queueLocalCandidate(t, { t: 'ice', id: t.offerId, r: 'h', c: { candidate: localV4Line } });
    assert.equal(t.exchange.local.signalsQueued, 1);
    assert.equal(t.exchange.local.signalsSent, 0);
    assert.equal(t.exchange.local.signalsFailed, 1);
    const failure = hostEvents.find((event) => event.type === 'connection-failure');
    assert.equal(failure.detail.trigger, 'ice-signaling-failed');
    assert.equal(failure.detail.exchange.local.signalsFailed, 1);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('remote candidates arriving before the description are queued then applied once', async () => {
  const { host, guest } = await signalPair();
  try {
    const pc = { close() {}, addIceCandidate: async () => {} };
    const t = host._newTransport('h', 'offer1234', null, pc, 'h');
    host.t = t;
    host._acceptRemoteCandidate({
      t: 'ice', id: 'offer1234', r: 'g',
      c: { candidate: remoteV4Line, sdpMid: '0', sdpMLineIndex: 0 },
    });
    assert.equal(t.exchange.remote.signalsQueued, 1);
    assert.equal(t.exchange.remote.signalsApplied, 0);
    t.remoteSet = true;
    await host._flushRemoteCandidates(t);
    assert.equal(t.exchange.remote.signalsFlushed, 1);
    assert.equal(t.exchange.remote.signalsApplied, 1);
    assert.equal(t.exchange.remote.rejected.addFailed, 0);
    assert.equal(t.iceSummary.remote.ipv4.srflx, 1);
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('guest-offer grants stay valid for the full signaling budget before expiring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, guest, hostEvents } = await signalPair();
  try {
    host.sendSignalFn = () => true; // Simulate a relay where the grant reaches nobody yet.
    host._requestGuestOffer();
    assert.ok(host.pendingGuestGrant);
    t.mock.timers.tick(5_000);
    assert.ok(host.pendingGuestGrant, 'a five-second mobile delay must not expire the grant');
    assert.equal(hostEvents.some((event) => event.type === 'connection-trace' && event.detail.code === 'grant-expired'), false);
    t.mock.timers.tick(10_000);
    assert.equal(host.pendingGuestGrant, null);
    const traces = hostEvents.filter((event) => event.type === 'connection-trace').map((event) => event.detail);
    assert.equal(traces[0].code, 'grant-sent');
    assert.equal(traces[0].attempt, 1);
    assert.ok(traces.some((trace) => trace.code === 'grant-expired' && trace.attempt === 1));
    assert.ok(traces.some((trace) => trace.code === 'retry-scheduled' && trace.initiator === 'h'));
  } finally {
    host.dispose();
    guest.dispose();
  }
});

test('failed direct attempts emit category, safe trigger and next initiator traces', async () => {
  const { host, guest, hostEvents } = await signalPair();
  try {
    const summary = summaryFromLines([localV4Line], [remoteV6Line]);
    host.t = {
      role: 'h', offerer: 'h', attempt: 7, closed: false, authenticated: false, remoteSet: true,
      pc: { close() {} }, dc: null, iceSummary: summary,
    };
    host.pendingUpdate = null;
    host.attemptSeq = 7;
    host._transportLost(host.t, 'connect_timeout');
    const failure = hostEvents.find((event) => event.type === 'connection-failure');
    assert.deepEqual(failure.detail, { attempt: 7, reason: 'no-common-family', trigger: 'connect-timeout' });
    const retry = hostEvents.filter((event) => event.type === 'connection-progress').at(-1);
    assert.equal(retry.detail.phase, 'retrying');
    assert.equal(retry.detail.initiator, 'g');
    assert.equal(retry.detail.attempt, 8);
    const trace = hostEvents.filter((event) => event.type === 'connection-trace').at(-1);
    assert.deepEqual(trace.detail, { code: 'retry-scheduled', attempt: 8, initiator: 'g' });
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
  const waiting = connectionDialogCopy({ mode: 'connecting', phase: 'verifying', statusKey: 'app.connectionPhase.waiting' });
  assert.equal(waiting.status, 'Connected - waiting for the file list');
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
