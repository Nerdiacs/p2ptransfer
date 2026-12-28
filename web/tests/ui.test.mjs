import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FILE_KINDS, SpeedMeter, aggregateFileProgress, emptyTypeMix, fileKind, summarizeFiles,
} from '../src/app/metrics.js';
import { MODES, buildScene, sceneLaneCount, scenePulseCount } from '../src/bg/scene.js';
import {
  ambientPointFade, ambientRibbonOffset, buildAmbientScene, randomAmbientSeed,
  sampleAmbientLane, sampleAmbientPoint,
} from '../src/bg/ambient.js';
import { clientNameFromPublicKey } from '../src/app/client-name.js';
import { pageSlice, fitPageSize } from '../src/app/pagination.js';
import { formatCount, parseCount } from '../src/app/format.js';
import { loadStats, normalizeICEServers, normalizePaddingMode, sessionPaddingMode } from '../src/app/config.js';
import { RELAY_RETRY_LIMITS, SESSION_RECOVERY_LIMITS, relayRetryDelay, sessionRetryDelay } from '../src/net/retry.js';
import { SessionRecovery } from '../src/net/recovery.js';
import {
  selectedConnectionInfo, connectionPathKey, normalizeConnectionPath,
} from '../src/net/connection-path.js';
import { KEY_SETUP_MIN_MS, KeySetupRun, formatKeySetupPercent } from '../src/app/key-setup.js';
import { HostController, canStartSessionFromRelay } from '../src/app/host.js';
import { GuestController } from '../src/app/guest.js';
import { createSignalingDiagnostics } from '../src/net/signaling-diagnostics.js';
import { AnalysisQueue } from '../src/app/analysis-queue.js';
import { generateIdentity } from '../src/core/crypto.js';
import { b64uEncode, randomId } from '../src/core/encoding.js';
import { MAX_FILE_BYTES, MAX_MANIFEST_BYTES } from '../src/core/manifest.js';

test('relay accepted only starts a session after the local host click', () => {
  const pending = { pending: true, session: null, status: 'pending' };
  assert.equal(canStartSessionFromRelay(pending), false);
  assert.equal(canStartSessionFromRelay({ ...pending, status: 'accepting', session: {} }), false);
  assert.equal(canStartSessionFromRelay({ pending: false, session: null, status: 'accepting' }), false);
  assert.equal(canStartSessionFromRelay({ pending: true, session: null, status: 'accepting' }), true);

  const started = [];
  const fakeHost = {
    destroyed: false,
    clientForRelay: () => pending,
    startClientSession: (client) => { started.push(client); },
  };
  HostController.prototype.handleRelayMessage.call(fakeHost, { type: 'accepted', client: 'id' }, 1);
  assert.equal(started.length, 0, 'forged accepted must not start a pending session');
  pending.status = 'accepting';
  HostController.prototype.handleRelayMessage.call(fakeHost, { type: 'accepted', client: 'id' }, 1);
  assert.equal(started.length, 1);
});

test('host sharing checks enforce per-file and manifest byte ceilings', () => {
  const shared = (id, size) => ({ shareAccepted: true, status: 'ready', result: { size, blob: new Blob([]) } });
  const fakeHost = (files) => ({ files, manifestRev: 1 });
  const candidate = (size) => ({ status: 'ready', result: { size } });
  assert.equal(HostController.prototype.canShareMore.call(
    fakeHost([shared(1, MAX_MANIFEST_BYTES - 10)]), candidate(11),
  ), false);
  assert.equal(HostController.prototype.canShareMore.call(
    fakeHost([shared(1, MAX_MANIFEST_BYTES - 10)]), candidate(10),
  ), true);
  assert.equal(HostController.prototype.canShareMore.call(fakeHost([]), candidate(MAX_FILE_BYTES + 1)), false);
  assert.equal(HostController.prototype.canShareMore.call(
    { files: [], manifestRev: 0xffffffff }, candidate(1),
  ), false);
});

test('file types collapse to coarse classes without exposing names', () => {
  assert.equal(fileKind('photo.PNG'), 'image');
  assert.equal(fileKind('report.final.pdf'), 'document');
  assert.equal(fileKind('clip.webm'), 'media');
  assert.equal(fileKind('bundle.tar'), 'archive');
  assert.equal(fileKind('archive.bin'), 'other');
  assert.equal(fileKind('noextension'), 'other');
  assert.deepEqual(FILE_KINDS, ['image', 'document', 'media', 'archive', 'other']);
});

test('summarizeFiles produces count, bytes and a complete type mix', () => {
  const summary = summarizeFiles([
    { name: 'a.png', size: 10 },
    { name: 'b.mp4', size: 20 },
    { name: 'c.unknownbin', size: 5 },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.totalBytes, 35);
  assert.deepEqual(summary.typeMix, { image: 1, document: 0, media: 1, archive: 0, other: 1 });
  assert.deepEqual(summarizeFiles(null), { count: 0, totalBytes: 0, typeMix: emptyTypeMix() });
});

test('aggregate file progress averages started clients and ignores not-started ones', () => {
  const mixed = aggregateFileProgress(100, [
    { started: true, complete: false, bytes: 75, downloading: true },
    { started: true, complete: false, bytes: 25, downloading: false },
    { started: false, complete: false, bytes: 90, downloading: false },
  ]);
  assert.ok(Math.abs(mixed.ratio - 0.5) < 1e-9);
  assert.equal(mixed.done, 0);
  assert.equal(mixed.total, 2);
  assert.equal(mixed.downloading, true);
  const mixedStates = aggregateFileProgress(100, [
    { started: true, complete: true, bytes: 100, downloading: false },
    { started: true, complete: false, bytes: 25, downloading: false },
  ]);
  assert.ok(Math.abs(mixedStates.ratio - 0.625) < 1e-9);
  assert.equal(mixedStates.done, 1);
  assert.equal(mixedStates.downloading, false);
  assert.deepEqual(aggregateFileProgress(100, []), { ratio: 0, done: 0, total: 0, downloading: false });
  assert.deepEqual(aggregateFileProgress(100, [{ started: false, complete: true, bytes: 100 }]), {
    ratio: 0, done: 0, total: 0, downloading: false,
  });
  assert.equal(aggregateFileProgress(0, [{ started: true, complete: false, bytes: 0 }]).ratio, 0);
  assert.equal(aggregateFileProgress(0, [{ started: true, complete: true, bytes: 0 }]).ratio, 1);
});

test('speed meter smooths over a rolling window and resets cleanly', () => {
  const meter = new SpeedMeter({ windowMs: 1000 });
  assert.equal(meter.sample(0, 0), 0);
  assert.equal(meter.sample(1000, 500), 2000);
  const next = meter.sample(2000, 1000);
  assert.ok(next > 1500 && next < 2500);
  assert.equal(meter.sample(500, 1500), next, 'byte regressions are ignored');
  meter.reset();
  assert.equal(meter.rate, 0);
  assert.equal(meter.samples.length, 0);
});

test('scene builder clamps hostile input and stays within render bounds', () => {
  for (const mode of MODES) {
    const scene = buildScene({
      mode, files: 1e9, bytes: -50, clients: 999, speed: Infinity, progress: 9,
      typeMix: { image: -2, document: 4, media: 'x', archive: 1, other: 1, ignored: 99 },
    });
    assert.equal(scene.mode, mode);
    assert.equal(scene.files, 32);
    assert.equal(scene.clients, 20);
    assert.equal(scene.progress, 1);
    assert.ok(scene.speedScale >= 0 && scene.speedScale <= 1);
    assert.ok(scene.fileScale >= 0 && scene.fileScale <= 1);
    assert.ok(scene.sizeScale >= 0.08 && scene.sizeScale <= 1);
    assert.ok(sceneLaneCount(scene) >= 4 && sceneLaneCount(scene) <= 28);
    assert.ok(scenePulseCount(scene) >= 8 && scenePulseCount(scene) <= 48);
  }
  const empty = buildScene();
  assert.equal(empty.mode, 'idle');
  assert.equal(empty.files, 0);
  assert.equal(empty.mixShare.other, 1);
});

test('ambient background parameters are seeded, bounded and separate from transfer data', () => {
  const scene = buildAmbientScene(123456789);
  assert.deepEqual(buildAmbientScene(123456789), scene);
  assert.notDeepEqual(buildAmbientScene(987654321), scene);
  assert.deepEqual(buildAmbientScene(Number.NaN), buildAmbientScene(0));
  assert.ok(scene.lanes.length >= 6 && scene.lanes.length <= 9);
  assert.ok(scene.ribbons.length >= 2 && scene.ribbons.length <= 3);
  assert.ok(scene.points.length >= 5 && scene.points.length <= 9);
  assert.ok(scene.speed >= 0.72 && scene.speed <= 1.08);
  assert.ok(scene.gridAlpha >= 0.028 && scene.gridAlpha <= 0.04);
  for (const lane of scene.lanes) {
    assert.ok(lane.y > 0.08 && lane.y < 0.92);
    assert.ok(lane.amplitude >= 0.022 && lane.amplitude <= 0.058);
    assert.ok(lane.width >= 0.7 && lane.width <= 1.45);
    assert.ok(lane.alpha >= 0.075 && lane.alpha <= 0.135);
    assert.ok(Number.isInteger(lane.color) && lane.color >= 0 && lane.color <= 3);
    assert.ok(Number.isFinite(sampleAmbientLane(lane, 0.37, 12.5)));
  }
  for (const ribbon of scene.ribbons) {
    assert.ok(Number.isFinite(ambientRibbonOffset(ribbon, 3.25)));
  }
  for (const point of scene.points) {
    assert.ok(point.lane >= 0 && point.lane < scene.lanes.length);
    assert.ok(Number.isFinite(sampleAmbientPoint(point, 7.5)));
  }
  const limited = buildAmbientScene(123456789, 2);
  assert.ok(limited.lanes.every((lane) => lane.color < 2));
  assert.ok(limited.ribbons.every((ribbon) => ribbon.color < 2));
  assert.ok(limited.points.every((point) => point.color < 2));
  assert.equal('mode' in scene, false);
  assert.equal('files' in scene, false);
  const seed = randomAmbientSeed();
  assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
});

test('ambient background motion is continuous and points fade at wrap edges', () => {
  const scene = buildAmbientScene(42);
  const step = 1 / 30;
  for (const lane of scene.lanes) {
    let previous = sampleAmbientLane(lane, 0.42, 0);
    for (let i = 1; i <= 180; i++) {
      const current = sampleAmbientLane(lane, 0.42, i * step);
      assert.ok(Math.abs(current - previous) < 0.006, `lane jumped at step ${i}`);
      previous = current;
    }
  }
  for (const point of scene.points) {
    const top = sampleAmbientPoint(point, 0);
    assert.ok(top >= 0 && top < 1);
    assert.ok(ambientPointFade(0) < 0.001 && ambientPointFade(1) < 0.001);
    const firstU = sampleAmbientPoint(point, 0);
    let previous = firstU * ambientPointFade(firstU);
    for (let i = 1; i <= 180; i++) {
      const time = i * step;
      const u = sampleAmbientPoint(point, time);
      const fade = ambientPointFade(u);
      const visual = u * fade;
      assert.ok(fade >= 0 && fade <= 1);
      assert.ok(Math.abs(visual - previous) < 0.01, `point jumped at step ${i}`);
      previous = visual;
    }
  }
});

test('client names derive deterministically from the public key', () => {
  const key = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : (i * 37) & 0xff));
  const name = clientNameFromPublicKey(key);
  assert.match(name, /^[A-Z][a-z]+[A-Z][a-z]+$/);
  assert.equal(clientNameFromPublicKey(new Uint8Array(key)), name);
  const other = new Uint8Array(key);
  other[10] ^= 0x01;
  assert.notEqual(clientNameFromPublicKey(other), name);
  assert.equal(clientNameFromPublicKey(new Uint8Array()), 'Client');
  const names = new Set();
  for (let i = 0; i < 240; i++) {
    const sample = new Uint8Array(65);
    sample[0] = 4;
    sample[1] = i & 0xff;
    sample[2] = (i * 7 + 3) & 0xff;
    sample[3] = (i * 13 + 5) & 0xff;
    names.add(clientNameFromPublicKey(sample));
  }
  assert.ok(names.size > 100, `expected a useful spread, got ${names.size}`);
});

test('host client status, offline state and pause controls follow the direct transport', () => {
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.render = () => {};
  const client = {
    key: 'c1', accepted: true, pending: false, status: 'connecting', peerOnline: false,
    transportOnline: true, session: { paused: false, pause() { this.paused = true; return true; }, resume() { this.paused = false; return true; } },
  };
  host.clients = new Map([[client.key, client]]);
  assert.equal(host.clientOffline(client), false, 'active direct transport is not offline without relay presence');
  assert.equal(host.clientStatus(client), 'Connected');
  host.sharedFiles = [];
  assert.equal(host.clientProgressText(client), 'Waiting for files');
  assert.equal(host.canPauseClient(client), false);
  assert.equal(host.globalPauseState().disabled, true);

  client.status = 'transfer';
  assert.equal(host.clientStatus(client), 'Transferring');
  assert.equal(host.canPauseClient(client), true);
  assert.deepEqual(host.globalPauseState(), { labelKey: 'app.pauseAll', disabled: false });
  host.toggleAllPause();
  assert.equal(client.session.paused, true);

  client.status = 'paused';
  assert.equal(host.clientStatus(client), 'Paused');
  assert.equal(host.canPauseClient(client), false);
  assert.equal(host.canResumeClient(client), true);
  assert.deepEqual(host.globalPauseState(), { labelKey: 'app.resumeAll', disabled: false });
  host.toggleAllPause();
  assert.equal(client.session.paused, false);

  client.transportOnline = false;
  assert.equal(host.clientStatus(client), 'Disconnected');
  assert.equal(host.clientOffline(client), true);
  assert.deepEqual(host.globalPauseState(), { labelKey: 'app.resumeAll', disabled: true });

  client.status = 'error';
  assert.equal(host.clientStatus(client), 'Stopped');
  assert.equal(host.clientOffline(client), true);
});

test('host client color state follows pause, completion and offline precedence', () => {
  const host = Object.create(HostController.prototype);
  const client = { accepted: true, status: 'connecting', peerOnline: true, transportOnline: true };
  assert.equal(host.clientVisualState(client), 'active');
  client.status = 'transfer';
  assert.equal(host.clientVisualState(client), 'active');
  client.status = 'paused';
  assert.equal(host.clientVisualState(client), 'paused');
  client.status = 'complete';
  assert.equal(host.clientVisualState(client), 'complete');
  client.transportOnline = false;
  client.peerOnline = false;
  assert.equal(host.clientVisualState(client), 'offline');
});

test('guest paused file rows report pause at any progress and keep completion distinct', () => {
  const guest = Object.create(GuestController.prototype);
  guest.phase = 'paused';
  const view = {
    retained: false, ready: false, requested: false, ratio: 0, saveState: null, fs: null,
  };
  assert.equal(guest.guestFilePaused(view), true);
  assert.equal(guest.guestFileStatus(view), 'Paused');
  view.requested = true;
  view.ratio = 0.25;
  view.fs = { status: 'receiving', bytes: 25 };
  assert.equal(guest.guestFileStatus(view), 'Paused at 25%');
  guest.phase = 'transfer';
  assert.equal(guest.guestFilePaused(view), false);
  assert.equal(guest.guestFileStatus(view), 'Downloading 25%');
  guest.phase = 'paused';
  view.ready = true;
  assert.equal(guest.guestFilePaused(view), false);
  assert.equal(guest.guestFileStatus(view), 'Ready to save');
});

test('host reconnect status shows Connecting instead of Transferring without a transport', () => {
  const host = Object.create(HostController.prototype);
  const client = { key: 'c2', accepted: true, status: 'transfer', peerOnline: true, transportOnline: false };
  assert.equal(host.clientStatus(client), 'Connecting…');
  assert.equal(host.clientOffline(client), false);
  client.status = 'complete';
  assert.equal(host.clientStatus(client), 'Complete');
});

test('host detects duplicate files by content hash', () => {
  const host = Object.create(HostController.prototype);
  const first = { key: 1, sourceHash: 'abc' };
  const pending = { key: 2, sourceHash: null };
  const duplicate = { key: 3, sourceHash: 'abc' };
  host.files = [first, pending, duplicate];
  assert.equal(host.isDuplicateFile(first), true);
  assert.equal(host.isDuplicateFile(pending), false);
  assert.equal(host.isDuplicateFile(duplicate), true);
  host.files = [first, pending];
  assert.equal(host.isDuplicateFile(first), false);
});

test('desktop pagination clamps pages and measures row fit', () => {
  const last = pageSlice([1, 2, 3, 4, 5], 2, 99, false);
  assert.deepEqual(last, { items: [5], page: 3, pages: 3 });
  assert.deepEqual(pageSlice([1, 2, 3], 2, 2, true), { items: [1, 2, 3], page: 1, pages: 1 });
  const viewport = { clientHeight: 100, querySelectorAll: () => [{ offsetHeight: 30 }, { offsetHeight: 40 }] };
  assert.deepEqual(fitPageSize(viewport, '.file-row', 0, 1), { unit: 40, size: 2 });
  assert.deepEqual(fitPageSize(null, '.file-row', 40, 2), { unit: 40, size: 2 });
});

test('scene drivers change with files, clients, type mix and speed', () => {
  const small = buildScene({ files: 1, bytes: 100, clients: 0, speed: 0, typeMix: { image: 1 } });
  const large = buildScene({ files: 20, bytes: 5e9, clients: 12, speed: 50e6, typeMix: { document: 20 } });
  assert.ok(large.fileScale > small.fileScale);
  assert.ok(large.sizeScale > small.sizeScale);
  assert.ok(large.clientScale > small.clientScale);
  assert.ok(large.speedScale > small.speedScale);
  assert.ok(sceneLaneCount(large) > sceneLaneCount(small));
  assert.ok(scenePulseCount(large) > scenePulseCount(small));
  assert.equal(small.mixShare.image, 1);
  assert.equal(large.mixShare.document, 1);
});

test('stats counters parse strictly as uint64 decimal strings', () => {
  assert.equal(parseCount('0'), 0n);
  assert.equal(parseCount('18446744073709551615'), 18446744073709551615n);
  for (const bad of ['', '01', '-1', '+1', '1,000', ' 1', '1\n', '18446744073709551616', 123, null, undefined]) {
    assert.equal(parseCount(bad), null, `accepted ${String(bad)}`);
  }
});

test('formatCount uses locale grouping for large values', () => {
  assert.equal(formatCount(0n, 'en'), '0');
  assert.equal(formatCount(1234567n, 'en'), '1,234,567');
  assert.equal(formatCount(1234567n, 'de'), '1.234.567');
  assert.equal(formatCount(9007199254740993n, 'en'), '9,007,199,254,740,993');
  assert.equal(formatCount(18446744073709551615n, 'de'), '18.446.744.073.709.551.615');
  assert.equal(formatCount(18446744073709551616n, 'en'), '-');
  assert.equal(formatCount(-1n, 'en'), '-');
  assert.equal(formatCount('123', 'en'), '-');
});

test('relay retry backoff grows exponentially, applies bounded jitter and caps the delay', () => {
  assert.equal(relayRetryDelay(1, () => 0.5), 1000);
  assert.equal(relayRetryDelay(2, () => 0.5), 2000);
  assert.equal(relayRetryDelay(4, () => 0.5), 8000);
  assert.equal(relayRetryDelay(20, () => 0.5), RELAY_RETRY_LIMITS.maxDelayMs);
  assert.equal(relayRetryDelay(1, () => 0), 800);
  assert.equal(relayRetryDelay(1, () => 1), 1200);
  assert.equal(relayRetryDelay(5, () => 1), RELAY_RETRY_LIMITS.maxDelayMs);
  assert.equal(relayRetryDelay(0, () => 0.5), 1000);
  assert.equal(relayRetryDelay('bad', () => 0.5), 1000);
});


test('session recovery keeps one deadline across signaling retries and closes only once', () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  let closes = 0;
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.timer.at;
      next.timer.fn();
    }
    now = target;
  };
  const recovery = new SessionRecovery({
    signaling: true,
    direct: false,
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    onClose: () => { closes += 1; },
  });
  advance(30_000);
  recovery.setSignaling(false);
  recovery.setSignaling(true);
  assert.equal(closes, 0);
  advance(29_999);
  assert.equal(closes, 0);
  advance(1);
  assert.equal(closes, 1);
  recovery.setSignaling(true);
  recovery.dispose();
  advance(120_000);
  assert.equal(closes, 1);
});

test('session recovery calls default timers without an instance receiver', () => {
  const { setTimeout: defaultSet, clearTimeout: defaultClear } = globalThis;
  const timerId = 7;
  let cleared = 0;
  const checkReceiver = (name, receiver) => {
    assert.ok(receiver === undefined || receiver === globalThis, `${name} receiver`);
  };
  globalThis.setTimeout = function () { checkReceiver('setTimeout', this); return timerId; };
  globalThis.clearTimeout = function (id) {
    checkReceiver('clearTimeout', this);
    assert.equal(id, timerId);
    cleared += 1;
  };
  try {
    new SessionRecovery({ signaling: true, direct: false }).dispose();
    assert.equal(cleared, 1);
  } finally {
    globalThis.setTimeout = defaultSet;
    globalThis.clearTimeout = defaultClear;
  }
});

test('session recovery clears only after a stable direct connection and never grants a fresh minute after it drops', () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  let closes = 0;
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.timer.at;
      next.timer.fn();
    }
    now = target;
  };
  const recovery = new SessionRecovery({
    signaling: true,
    direct: false,
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    onClose: () => { closes += 1; },
  });
  advance(5_000);
  recovery.setDirect(true);
  advance(SESSION_RECOVERY_LIMITS.stableMs - 1);
  assert.equal(recovery.directStable, false);
  advance(1);
  assert.equal(recovery.directStable, true);
  recovery.setSignaling(false);
  advance(SESSION_RECOVERY_LIMITS.windowMs + 5_000);
  assert.equal(closes, 0);
  recovery.setDirect(false);
  assert.equal(closes, 1);
});

test('session retry backoff uses the shared bounded jittered policy', () => {
  assert.equal(sessionRetryDelay(1, () => 0.5), SESSION_RECOVERY_LIMITS.baseDelayMs);
  assert.equal(sessionRetryDelay(3, () => 0.5), 2_000);
  assert.equal(sessionRetryDelay(20, () => 0.5), SESSION_RECOVERY_LIMITS.maxDelayMs);
  assert.equal(sessionRetryDelay(1, () => 0), 400);
  assert.equal(sessionRetryDelay(1, () => 1), 600);
});

test('padding settings validate config values and map disabled for sessions', () => {
  assert.equal(normalizePaddingMode('disabled'), 'disabled');
  assert.equal(normalizePaddingMode('balanced'), 'balanced');
  assert.equal(normalizePaddingMode('strong'), 'strong');
  assert.equal(normalizePaddingMode('off'), 'balanced');
  assert.equal(normalizePaddingMode(null), 'balanced');
  assert.equal(sessionPaddingMode('disabled'), 'off');
  assert.equal(sessionPaddingMode('balanced'), 'balanced');
  assert.equal(sessionPaddingMode('strong'), 'strong');
  assert.equal(sessionPaddingMode(undefined), 'balanced');
});

test('ICE config keeps the single STUN URL shape and drops everything else', () => {
  const normalized = normalizeICEServers([
    { urls: 'stun:stun.example:3478', username: 'secret', credential: 'secret' },
    { urls: ['stuns:stun.example:5349'] },
    { urls: 'turn:turn.example:3478' },
    { urls: 'stun:' },
    null,
  ]);
  assert.deepEqual(normalized, [{ urls: 'stun:stun.example:3478' }]);
  assert.equal(Object.hasOwn(normalized[0], 'credential'), false);
  assert.deepEqual(normalizeICEServers({ urls: 'stun:example' }), []);
});

test('loadStats accepts only enabled strict decimal payloads', async () => {
  const original = globalThis.fetch;
  let body = { enabled: false };
  let ok = true;
  globalThis.fetch = async () => ({ ok, json: async () => body });
  try {
    assert.equal(await loadStats(), null);
    body = { enabled: true, completedTransfers: '1234567', activeSessions: '3' };
    const stats = await loadStats();
    assert.equal(stats.completedTransfers, 1234567n);
    assert.equal(stats.activeSessions, 3n);
    for (const bad of [
      { enabled: true, completedTransfers: '1,234', activeSessions: '3' },
      { enabled: true, completedTransfers: '1', activeSessions: '-1' },
      { enabled: true },
      null,
    ]) {
      body = bad;
      await assert.rejects(loadStats(), /stats_invalid/);
    }
    ok = false;
    await assert.rejects(loadStats(), /stats_http/);
  } finally {
    globalThis.fetch = original;
  }
});


test('key setup percentage formatting clamps and uses integer percent', () => {
  assert.equal(KEY_SETUP_MIN_MS, 2000);
  assert.equal(formatKeySetupPercent(0), '0%');
  assert.equal(formatKeySetupPercent(0.42), '42%');
  assert.equal(formatKeySetupPercent(0.999), '100%');
  assert.equal(formatKeySetupPercent(1), '100%');
  assert.equal(formatKeySetupPercent(-1), '0%');
  assert.equal(formatKeySetupPercent(Number.NaN), '0%');
});

function fakeKeySetupIntervals() {
  let id = 1;
  const timers = new Map();
  return {
    setIntervalFn: (fn, ms) => {
      const handle = id++;
      timers.set(handle, { fn, ms });
      return handle;
    },
    clearIntervalFn: (handle) => { timers.delete(handle); },
    pending: () => Array.from(timers.values()),
  };
}

test('key setup shows progress while generating and resolves immediately without an animation hold', async () => {
  let now = 0;
  const timers = fakeKeySetupIntervals();
  const ticks = [];
  let finish = null;
  const run = new KeySetupRun({ now: () => now, onTick: (state) => ticks.push(state), ...timers });
  const pending = run.run(() => new Promise((resolve) => { finish = resolve; }));
  assert.equal(run.state.progress, 0);
  assert.equal(timers.pending()[0].ms, 100);
  now = 1000;
  assert.ok(Math.abs(run.state.progress - 0.5) < 1e-9);
  assert.equal(formatKeySetupPercent(run.state.progress), '50%');
  timers.pending()[0].fn();
  assert.ok(Math.abs(ticks.at(-1).progress - 0.5) < 1e-9);
  now = 3200;
  assert.ok(run.state.progress >= 0.99 && run.state.progress < 1);
  finish('key');
  assert.equal(await pending, 'key');
  assert.equal(timers.pending().length, 0);
});

test('key setup cancellation stops progress and discards the completed task', async () => {
  let now = 0;
  const timers = fakeKeySetupIntervals();
  let finish = null;
  const run = new KeySetupRun({ now: () => now, ...timers });
  const pending = run.run(() => new Promise((resolve) => { finish = resolve; }));
  assert.equal(timers.pending().length, 1);
  run.cancel();
  assert.equal(timers.pending().length, 0);
  finish('key');
  assert.equal(await pending, null);
});

test('candidate pair classification reports direct and NAT traversal paths without addresses', () => {
  const stats = (localType, remoteType, extra = {}) => new Map([
    ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P', ...extra.transport }],
    ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', nominated: true, state: 'succeeded', ...extra.pair }],
    ['L', { id: 'L', type: 'local-candidate', candidateType: localType }],
    ['R', { id: 'R', type: 'remote-candidate', candidateType: remoteType }],
  ]);
  const path = (value) => selectedConnectionInfo(value)?.state ?? null;
  assert.equal(path(stats('host', 'host')), 'direct-local');
  assert.equal(path(stats('srflx', 'host')), 'direct-nat');
  assert.equal(path(stats('host', 'prflx')), 'direct-nat');
  assert.equal(path(stats('host', 'relay')), null);
  assert.equal(path(stats('relay', 'relay')), null);
  assert.equal(path(stats('host', 'host', { transport: { selectedCandidatePairId: 'missing' } })), 'direct-local');
  assert.equal(path(stats(undefined, 'host')), null);
  assert.equal(path(new Map()), null);
  assert.equal(path(null), null);

  const noTransport = new Map([
    ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', nominated: true, state: 'succeeded' }],
    ['L', { id: 'L', type: 'local-candidate', candidateType: 'host' }],
    ['R', { id: 'R', type: 'remote-candidate', candidateType: 'host' }],
  ]);
  assert.equal(path(noTransport), 'direct-local');
  assert.equal(normalizeConnectionPath('direct-nat'), 'direct-nat');
  assert.equal(normalizeConnectionPath('relay'), 'unavailable');
  assert.equal(normalizeConnectionPath('bogus'), 'unavailable');
  assert.equal(normalizeConnectionPath(null), 'unavailable');
  assert.equal(connectionPathKey('direct-local'), 'app.connectionPath.directLocal');
  assert.equal(connectionPathKey('direct-nat'), 'app.connectionPath.directNat');
  assert.equal(connectionPathKey('unknown'), 'app.connectionPath.unavailable');
});


test('connection path events update only the matching host client and the guest view', () => {
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.phase = 'waiting';
  const first = { key: 'one', accepted: true, connectionPath: 'checking' };
  const second = { key: 'two', accepted: true, connectionPath: 'checking' };
  host.clients = new Map([[first.key, first], [second.key, second]]);
  let hostUpdates = 0;
  host.updateClientProgressUI = () => { hostUpdates += 1; };
  host.onClientEvent(first, 'connection-path', { state: 'direct-nat' });
  assert.equal(first.connectionPath, 'direct-nat');
  assert.equal(second.connectionPath, 'checking');
  assert.equal(hostUpdates, 1);
  host.onClientEvent(second, 'connection-path', { state: 'direct-local' });
  assert.equal(first.connectionPath, 'direct-nat');
  assert.equal(second.connectionPath, 'direct-local');
  host.onClientEvent(second, 'connection-path', { state: 'invalid' });
  assert.equal(second.connectionPath, 'unavailable');

  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.connectionPath = 'checking';
  let guestUpdates = 0;
  guest.updateConnectionPathUI = () => { guestUpdates += 1; };
  guest.onSessionEvent('connection-path', { state: 'direct-nat' });
  assert.equal(guest.connectionPath, 'direct-nat');
  assert.equal(guestUpdates, 1);
});

test('connection progress and failure copy update without rebuilding the page', (t) => {
  const info = console.info;
  const warn = console.warn;
  console.info = () => {};
  console.warn = () => {};
  t.after(() => { console.info = info; console.warn = warn; });
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.phase = 'waiting';
  const client = {
    key: 'one', accepted: true, transportOnline: false, connectionPath: 'checking',
    connectionProgress: { phase: 'signaling', attempt: 1, initiator: 'h' }, connectionFailure: null,
  };
  host.clients = new Map([[client.key, client]]);
  let updates = 0;
  host.updateClientProgressUI = () => { updates += 1; };
  host.onClientEvent(client, 'connection-progress', { phase: 'checking', attempt: 2, initiator: 'g' });
  assert.deepEqual(client.connectionProgress, { phase: 'checking', attempt: 2, initiator: 'g' });
  assert.equal(host.clientConnectionView(client).key, 'app.connectionPhase.checking');
  assert.equal(host.clientConnectionDetailKey(client), null);
  host.onClientEvent(client, 'connection-failure', { reason: 'no-common-family' });
  assert.equal(host.clientConnectionView(client).key, 'app.connectionPhase.retrying');
  assert.equal(host.clientConnectionDetailKey(client), 'app.connectionFailure.noCommonFamily');
  client.transportOnline = true;
  client.connectionPath = 'direct-nat';
  assert.equal(host.clientConnectionView(client).key, 'app.connectionPath.directNat');
  assert.equal(host.clientConnectionDetailKey(client), null);
  assert.equal(updates, 2);

  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.phase = 'connecting';
  guest.session = {};
  guest.transportOnline = false;
  guest.hostGone = false;
  guest.connectionPath = 'checking';
  guest.connectionProgress = { phase: 'signaling', attempt: 1, initiator: 'h' };
  guest.connectionFailure = null;
  guest.updateConnectionPathUI = () => {};
  guest.onSessionEvent('connection-progress', { phase: 'discovering', attempt: 1, initiator: 'h' });
  assert.equal(guest.guestConnectionView().key, 'app.connectionPhase.discovering');
  guest.onSessionEvent('connection-failure', { reason: 'no-direct-path' });
  assert.equal(guest.guestConnectionView().key, 'app.connectionPhase.retrying');
  assert.equal(guest.guestConnectionDetailKey(), 'app.connectionFailure.noDirectPath');
});

test('initial connection dialog view tracks first-attempt progress and terminal failure', () => {
  const guest = Object.create(GuestController.prototype);
  guest.phase = 'connecting';
  guest.terminal = null;
  guest.connectionProgress = { phase: 'checking', attempt: 1, initiator: 'h' };
  guest.connectionFailure = null;
  guest.transportOnline = false;
  let view = guest.initialConnectionDialogView();
  assert.equal(view.mode, 'connecting');
  assert.equal(view.phase, 'checking');
  assert.equal(view.statusKey, null);
  assert.equal(view.failureKey, null);
  guest.transportOnline = true;
  view = guest.initialConnectionDialogView();
  assert.equal(view.statusKey, 'app.connectionPhase.waiting', 'the dialog stays until manifest acceptance');
  guest.transportOnline = false;
  guest.connectionFailure = 'no-common-family';
  view = guest.initialConnectionDialogView();
  assert.equal(view.failureKey, 'app.connectionFailure.noCommonFamily');
  guest.phase = 'ended';
  guest.terminal = { bodyKey: 'app.hostEnded', vars: {} };
  view = guest.initialConnectionDialogView();
  assert.equal(view.mode, 'failed');
  assert.equal(view.terminalKey, 'app.hostEnded');
  assert.equal(view.failureKey, 'app.connectionFailure.noCommonFamily');
  guest.destroyed = false;
  guest.initialConnectionOpen = true;
  assert.equal(guest.shouldConfirmLeave(), true, 'the dialog X always runs the leave confirmation');
  guest.initialConnectionOpen = false;
  assert.equal(guest.shouldConfirmLeave(), false);
});

test('initial connection dialog survives authentication and closes after manifest acceptance', () => {
  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.terminal = null;
  guest.phase = 'connecting';
  guest.initialConnectionOpen = true;
  guest.connectionDialog = null;
  guest.connectionFailure = null;
  guest.connectionProgress = { phase: 'verifying', attempt: 1, initiator: 'h' };
  guest.transportOnline = false;
  guest.session = {};
  guest.hostGone = false;
  guest.wsOnline = true;
  guest.recovery = { setDirect() {} };
  guest.connectionPath = 'checking';
  guest.connectionDialog = { close() {} };
  let dismissed = 0;
  const dismiss = GuestController.prototype.dismissInitialConnectionDialog;
  guest.dismissInitialConnectionDialog = function dismissSpy() { dismissed += 1; dismiss.call(this); };
  guest.syncInitialConnectionDialog = () => {};
  guest.render = () => {};
  guest.updateBg = () => {};
  guest.updateProgressUI = () => {};
  guest.onSessionEvent('transport', { state: 'online' });
  assert.equal(guest.transportOnline, true);
  assert.equal(dismissed, 0, 'authentication alone must not dismiss the initial dialog');
  assert.equal(guest.initialConnectionDialogView().statusKey, 'app.connectionPhase.waiting');

  guest.player = { close() {} };
  guest.saver = { clear() {} };
  guest.downloadedFiles = new Set();
  guest.retainedFiles = new Map();
  guest.fileStates = new Map();
  guest.manifest = null;
  guest.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: 0 };
  guest.filePage = 1;
  guest.closedNotice = null;
  guest.session = { acceptManifest: () => true };
  guest.onSessionEvent('manifest', { manifest: { rev: 1, files: [] } });
  assert.equal(guest.phase, 'transfer');
  assert.equal(dismissed, 1, 'manifest acceptance makes the transfer view usable');
  assert.equal(guest.initialConnectionOpen, false);
  assert.equal(guest.connectionDialog, null);
});

test('controller signal boundaries count parsing, drops and relay errors without payload data', () => {
  const guest = Object.create(GuestController.prototype);
  guest.terminal = false;
  guest.signalingDiagnostics = createSignalingDiagnostics();
  let guestSeen = 0;
  guest.session = { handleSignal(value) { guestSeen += 1; assert.equal(value.t, 'ice'); } };
  guest.handleRelayMessage({ type: 'signal', data: '{"t":"ice","c":{"candidate":"secret"}}' });
  guest.handleRelayMessage({ type: 'signal', data: 'not-json' });
  guest.handleRelayMessage({ type: 'signal', data: '{"t":"unknown"}' });
  guest.handleRelayMessage({ type: 'error', code: 'peer_busy' });
  assert.equal(guestSeen, 1);
  assert.equal(guest.signalingDiagnostics.inbound.frames, 3);
  assert.equal(guest.signalingDiagnostics.inbound.parsed, 2);
  assert.equal(guest.signalingDiagnostics.inbound.dropped.parseFailed, 1);
  assert.equal(guest.signalingDiagnostics.inbound.dropped.invalidType, 1);
  assert.equal(guest.signalingDiagnostics.relayErrors.peerBusy, 1);
  assert.equal(JSON.stringify(guest.signalingDiagnostics).includes('secret'), false);

  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.phase = 'waiting';
  let hostSeen = 0;
  const client = {
    signalingDiagnostics: createSignalingDiagnostics(),
    session: { handleSignal(value) { hostSeen += 1; assert.equal(value.t, 'answer'); } },
  };
  host.clientForRelay = (id) => (id === 'client-one' ? client : null);
  host.handleRelayMessage({ type: 'signal', client: 'client-one', data: '{"t":"answer"}' }, 1);
  host.handleRelayMessage({ type: 'signal', client: 'client-one', data: '' }, 1);
  host.handleRelayMessage({ type: 'error', client: 'client-one', code: 'rate_limited' }, 1);
  assert.equal(hostSeen, 1);
  assert.equal(client.signalingDiagnostics.inbound.frames, 2);
  assert.equal(client.signalingDiagnostics.inbound.parsed, 1);
  assert.equal(client.signalingDiagnostics.inbound.dropped.malformedOuter, 1);
  assert.equal(client.signalingDiagnostics.relayErrors.rateLimited, 1);
});

test('incompatible peer failures use failed dialog copy instead of retry copy', () => {
  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.phase = 'connecting';
  guest.terminal = null;
  guest.transportOnline = false;
  guest.connectionProgress = { phase: 'signaling', attempt: 1, initiator: 'h' };
  guest.connectionFailure = null;
  guest.connectionDialog = null;
  guest.syncInitialConnectionDialog = () => {};
  guest.updateConnectionPathUI = () => {};
  guest.onSessionEvent('connection-failure', { reason: 'incompatible-peer' });
  assert.equal(guest.connectionFailure, 'incompatible-peer');
  assert.equal(guest.connectionProgress.phase, 'failed');
  const view = guest.initialConnectionDialogView();
  assert.equal(view.mode, 'failed');
  assert.equal(view.failureKey, 'app.connectionFailure.incompatiblePeer');
});

test('analysis queue runs one latest job per file and drops obsolete results', () => {
  const sent = [];
  const results = [];
  const errors = [];
  const worker = { postMessage: (job) => sent.push(job) };
  const queue = new AnalysisQueue({ worker, onResult: (result) => results.push(result), onError: (job) => errors.push(job) });
  queue.schedule({ id: 1, requestId: 1, strip: true });
  queue.schedule({ id: 1, requestId: 2, strip: false });
  queue.schedule({ id: 2, requestId: 3, strip: true });
  assert.deepEqual(sent.map((job) => job.requestId), [1]);
  worker.onmessage({ data: { requestId: 1, id: 1, ok: true } });
  assert.deepEqual(results, []);
  assert.deepEqual(sent.map((job) => job.requestId), [1, 2]);
  worker.onmessage({ data: { requestId: 2, id: 1, ok: true } });
  assert.deepEqual(results.map((result) => result.requestId), [2]);
  queue.cancel(2);
  worker.onmessage({ data: { requestId: 3, id: 2, ok: false } });
  assert.deepEqual(results.map((result) => result.requestId), [2]);
  queue.schedule({ id: 3, requestId: 4, strip: true });
  worker.onerror();
  assert.deepEqual(errors.map((job) => job.requestId), [4]);
  queue.dispose();
});

test('a closed pending request cannot become a host client after derivation starts', async () => {
  const hostIdentity = await generateIdentity();
  const guestIdentity = await generateIdentity();
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.identity = hostIdentity;
  host.room = { id: randomId(), key: 1 };
  host.clients = new Map();
  host.pendingTokens = new Map();
  host.clientSeq = 0;
  host.maxClients = 20;
  host.render = () => {};
  host.updateBg = () => {};
  host.sendClientDecision = () => {};
  const clientId = randomId();
  const pending = host.addPendingClient(clientId, b64uEncode(guestIdentity.publicKeyRaw), 1, host.room.id);
  host.handleRelayMessage({ type: 'request_closed', client: clientId }, 1);
  await pending;
  await Promise.resolve();
  assert.equal(host.clients.size, 0);
  assert.equal(host.pendingTokens.size, 0);
});

test('host file removal updates the manifest without disposing the accepted session', () => {
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.files = [];
  host.manifestRev = 1;
  host.sharedManifest = {
    t: 'manifest', rev: 1, files: [{ id: 1, name: 'last.bin', size: 4, root: 'root' }],
  };
  const updates = [];
  let disposed = 0;
  const session = {
    manifestAccepted: true, completed: false,
    updateFiles(manifest, items) { updates.push({ manifest, items }); return true; },
    dispose() { disposed += 1; },
  };
  const client = {
    accepted: true, status: 'transfer', transportOnline: true, session,
    fileStates: new Map([[1, { status: 'queued', bytes: 0 }]]),
    progress: { fileId: 0, size: 0, bytes: 0, totalBytes: 0, totalSize: 0 },
  };
  host.clients = new Map([['client', client]]);
  host.clientFileTotals = () => ({ sent: 0, total: 0, done: 0, totalFiles: 0 });
  host.previewItems = () => [];
  host.player = { refresh: () => {} };

  host.syncSharedManifest();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].manifest.rev, 2);
  assert.deepEqual(updates[0].manifest.files, []);
  assert.equal(client.session, session);
  assert.equal(client.status, 'connecting');
  assert.equal(disposed, 0);
});

test('host expiry removes the client and tells the relay with a distinct reason', () => {
  const host = Object.create(HostController.prototype);
  host.destroyed = false;
  host.room = { key: 1 };
  host.relayState = 'online';
  host.relay = { sent: [], send(msg) { this.sent.push(msg); return true; } };
  host.speed = { reset() {} };
  host.player = { close() {} };
  host.render = () => {};
  host.updateBg = () => {};
  let disposed = 0;
  let recoveryDisposed = 0;
  const session = { dispose() { disposed += 1; } };
  const client = {
    key: 'client-1', id: randomId(), relayKey: 1, accepted: true, peerOnline: false,
    transportOnline: false, session, recovery: { dispose() { recoveryDisposed += 1; } },
  };
  host.clients = new Map([[client.key, client]]);
  host.expireClient(client, session);
  assert.deepEqual(host.relay.sent, [{ type: 'expire', client: client.id }]);
  assert.equal(disposed, 1);
  assert.equal(recoveryDisposed, 1);
  assert.equal(host.clients.size, 0);
});

test('guest relay loss preserves a live direct transport until that transport closes', () => {
  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.terminal = null;
  guest.hostGone = false;
  guest.phase = 'transfer';
  guest.transportOnline = true;
  guest.peerOnline = true;
  guest.wsOnline = true;
  guest.sessionTicket = 'ticket';
  let disposed = 0;
  let signalled = 0;
  guest.session = {
    noteSignal() { signalled += 1; },
    dispose() { disposed += 1; },
  };
  guest.clearReconnectTimer = () => {};
  guest.dropRelay = () => {};
  guest.updateBg = () => {};
  guest.render = () => {};
  const finished = [];
  guest.finishTerminal = (detail) => { finished.push(detail); guest.terminal = detail; };
  guest.handleSignalingGone('host_left');
  assert.equal(guest.hostGone, true);
  assert.equal(disposed, 0);
  assert.equal(finished.length, 0);
  assert.equal(signalled, 1);
  guest.onSessionEvent('transport', { state: 'offline' });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].bodyKey, 'app.hostEnded');
  assert.equal(disposed, 0);
});

test('guest manifest removal stays connected and terminal events cannot overwrite an ending', () => {
  const guest = Object.create(GuestController.prototype);
  guest.destroyed = false;
  guest.terminal = null;
  guest.hostGone = false;
  guest.phase = 'transfer';
  guest.transportOnline = true;
  guest.peerOnline = true;
  guest.wsOnline = true;
  guest.manifest = {
    t: 'manifest', rev: 1,
    files: [{ id: 1, name: 'a.bin', size: 8, root: 'root' }],
  };
  guest.fileStates = new Map([[1, { status: 'receiving', bytes: 4, blob: null }]]);
  guest.downloadedFiles = new Set();
  guest.retainedFiles = new Map();
  guest.downloadPreparations = new Set();
  const released = [];
  const retained = [];
  guest.session = {
    releaseRemovedFile(id) { released.push(id); },
    retainRemovedFile(id) { retained.push(id); },
  };
  const forgotten = [];
  guest.saver = { isSaving: () => false, forget(id) { forgotten.push(id); } };
  guest.player = { refresh: () => {} };
  guest.render = () => {};
  guest.updateBg = () => {};
  guest.updateProgressUI = () => {};
  const finished = [];
  guest.finishTerminal = (detail) => { finished.push(detail); guest.terminal = detail; };

  guest.onSessionEvent('manifest-update', {
    manifest: { t: 'manifest', rev: 2, files: [] }, added: [], removed: [1],
  });
  assert.equal(finished.length, 0);
  assert.equal(guest.phase, 'transfer');
  assert.equal(guest.transportOnline, true);
  assert.equal(guest.session !== null, true);
  assert.deepEqual(released, [1]);
  assert.deepEqual(retained, []);
  assert.deepEqual(forgotten, [1]);

  guest.hostGone = true;
  guest.terminal = { titleKey: 'app.fatalTitle', bodyKey: 'app.fatalReason', vars: {}, isError: true };
  guest.phase = 'ended';
  guest.onSessionEvent('transport', { state: 'offline' });
  assert.equal(finished.length, 0);
  assert.equal(guest.terminal.titleKey, 'app.fatalTitle');
});
