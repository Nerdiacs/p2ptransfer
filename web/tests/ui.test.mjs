import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FILE_KINDS, SpeedMeter, aggregateFileProgress, emptyTypeMix, fileKind, summarizeFiles,
} from '../src/app/metrics.js';
import { MODES, buildScene, sceneLaneCount, scenePulseCount } from '../src/bg/scene.js';
import { clientNameFromPublicKey } from '../src/app/client-name.js';
import { pageSlice, fitPageSize } from '../src/app/pagination.js';
import { formatCount, parseCount } from '../src/app/format.js';
import { loadStats } from '../src/app/config.js';
import { RELAY_RETRY_LIMITS, relayRetryDelay } from '../src/net/retry.js';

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
