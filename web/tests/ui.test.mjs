import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FILE_KINDS, SpeedMeter, emptyTypeMix, fileKind, summarizeFiles,
} from '../src/app/metrics.js';
import { MODES, buildScene, sceneLaneCount, scenePulseCount } from '../src/bg/scene.js';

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
