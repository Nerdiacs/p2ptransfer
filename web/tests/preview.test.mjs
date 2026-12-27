import test from 'node:test';
import assert from 'node:assert/strict';
import { previewKind, isPreviewKind, buildPreviewItems, previewNeighbor } from '../src/preview/catalog.js';
import {
  SPECTRUM_BANDS, spectrumRanges, spectrumLevels, normalizeSpectrumLevels, smoothSpectrumLevels,
} from '../src/preview/spectrum.js';
import { createMemoryFileSink } from '../src/staging/memory.js';
import { OpfsFileSink, openStagingStore, StorageError } from '../src/staging/store.js';
import { HostController } from '../src/app/host.js';
import { GuestController } from '../src/app/guest.js';

test('preview allowlist handles case and refuses active or document formats', () => {
  assert.equal(previewKind('holiday.PNG'), 'image');
  assert.equal(previewKind('clip.webm'), 'video');
  assert.equal(previewKind('song.flac'), 'audio');
  assert.equal(previewKind('no-extension'), null);
  assert.equal(previewKind('archive.tar.gz'), null);
  for (const name of ['page.html', 'vector.svg', 'document.pdf', 'data.xml', 'list.m3u8', 'script.js', 'photo.png.exe']) {
    assert.equal(previewKind(name), null, name);
  }
  assert.equal(isPreviewKind('other'), false);
});

test('preview playlist keeps transfer order and only includes ready previewable blobs', () => {
  const one = new Blob(['one']);
  const two = new Blob(['two']);
  const items = [
    { id: 1, name: 'notes.txt', blob: new Blob(['x']) },
    { id: 2, name: 'photo.png', blob: one },
    { id: 3, name: 'not-ready.jpg', blob: null },
    { id: 4, name: 'page.html', blob: new Blob(['<p>x</p>']) },
    { id: 5, name: 'song.mp3', blob: two },
    { id: 6, name: 'vector.svg', blob: new Blob(['<svg/>']) },
  ];
  const list = buildPreviewItems(items);
  assert.deepEqual(list.map((item) => [item.id, item.kind]), [[2, 'image'], [5, 'audio']]);
  assert.equal(list[0].blob, one);
  assert.equal(list[1].blob, two);
  assert.deepEqual(buildPreviewItems(null), []);
});

test('preview neighbor clamps at both ends and ignores unknown current ids', () => {
  const items = [{ id: 2, kind: 'image' }, { id: 5, kind: 'audio' }, { id: 8, kind: 'video' }];
  assert.equal(previewNeighbor(items, 2, -1), null);
  assert.equal(previewNeighbor(items, 2, 1).id, 5);
  assert.equal(previewNeighbor(items, 5, -1).id, 2);
  assert.equal(previewNeighbor(items, 8, 1), null);
  assert.equal(previewNeighbor(items, 99, 1), null);
});

test('spectrum bands split the audible range logarithmically into valid FFT ranges', () => {
  const ranges = spectrumRanges(48000, 2048, SPECTRUM_BANDS);
  assert.equal(ranges.length, SPECTRUM_BANDS);
  let previousStart = 0;
  for (const range of ranges) {
    assert.equal(Number.isInteger(range.start), true);
    assert.equal(Number.isInteger(range.end), true);
    assert.ok(range.start >= 1);
    assert.ok(range.end > range.start);
    assert.ok(range.end <= 1024);
    assert.ok(range.start >= previousStart);
    previousStart = range.start;
  }
  assert.ok(ranges[0].start <= 3, 'lowest band starts near 40 Hz');
  assert.ok(ranges.at(-1).end >= 680, 'highest band reaches about 16 kHz');
  assert.deepEqual(spectrumRanges(0, 2048, SPECTRUM_BANDS), []);
  assert.deepEqual(spectrumRanges(48000, 2000, SPECTRUM_BANDS), []);
});

test('spectrum levels put low and high tones in the expected bands', () => {
  const ranges = spectrumRanges(48000, 2048, SPECTRUM_BANDS);
  const low = new Uint8Array(1024);
  for (let bin = ranges[1].start; bin < ranges[1].end; bin += 1) low[bin] = 240;
  const lowLevels = spectrumLevels(low, ranges);
  assert.ok(lowLevels[1] > 0.7);
  assert.ok(lowLevels.at(-1) < 0.01);

  const high = new Uint8Array(1024);
  for (let bin = ranges.at(-2).start; bin < ranges.at(-2).end; bin += 1) high[bin] = 240;
  const highLevels = spectrumLevels(high, ranges);
  assert.ok(highLevels.at(-2) > 0.7);
  assert.ok(highLevels[0] < 0.01);
  assert.deepEqual(spectrumLevels(null, ranges), new Array(SPECTRUM_BANDS).fill(0));
});

test('spectrum runner input is validated and parent smoothing attacks faster than it releases', () => {
  assert.deepEqual(normalizeSpectrumLevels(['0.5', -1, 4, Number.NaN, 'x'], 5), [0.5, 0, 1, 0, 0]);
  assert.deepEqual(normalizeSpectrumLevels(null, 3), [0, 0, 0]);

  const start = [0, 0];
  const target = [1, 1];
  const attacked = smoothSpectrumLevels(start, target, 50, 2);
  const released = smoothSpectrumLevels(target, start, 50, 2);
  assert.ok(attacked[0] > 0.7);
  assert.ok(released[0] > 0.7);
  assert.ok(attacked[0] > 1 - released[0]);
  assert.deepEqual(smoothSpectrumLevels([0, 0], [0, 0], 10, 2), [0, 0]);
});

test('controllers expose the preview and lifecycle contract used by file rows', () => {
  for (const Controller of [HostController, GuestController]) {
    for (const method of ['previewItems', 'openPreview', 'onLocaleChange', 'dispose']) {
      assert.equal(typeof Controller.prototype[method], 'function', `${Controller.name}.${method}`);
    }
  }
  assert.equal(typeof GuestController.prototype.closeStaging, 'function');
  assert.equal(typeof GuestController.prototype.createFileSink, 'function');
});

test('memory staging sink preserves authenticated chunks and verifies size', async () => {
  const sink = createMemoryFileSink(5);
  await sink.append(new Uint8Array([1, 2]));
  await sink.append(new Uint8Array([3, 4, 5]));
  await sink.flush();
  const blob = await sink.commit();
  assert.equal(blob.size, 5);
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4, 5]);
  await assert.rejects(() => sink.append(new Uint8Array([6])), /sink_closed/);
  const overflow = createMemoryFileSink(2);
  await assert.rejects(() => overflow.append(new Uint8Array([1, 2, 3])), /sink_overflow/);
  await overflow.discard();
});

test('OPFS staging buffers records and writes only at flush boundaries', async () => {
  const writes = [];
  let closed = false;
  const handle = {
    async createWritable() {
      return {
        async write(chunk) { writes.push(Array.from(chunk)); },
        async close() { closed = true; },
        async abort() {},
      };
    },
    async getFile() {
      return new Blob(writes.map((chunk) => new Uint8Array(chunk)));
    },
  };
  const store = {
    dir: { async getFileHandle() { return handle; } },
    async removeFile() {},
  };
  const sink = new OpfsFileSink(store, 1, 5);
  await sink.open();
  await sink.append(new Uint8Array([1, 2]));
  await sink.append(new Uint8Array([3, 4, 5]));
  assert.equal(writes.length, 0, 'append may buffer without a storage write');
  await sink.flush();
  assert.deepEqual(writes, [[1, 2, 3, 4, 5]]);
  const blob = await sink.commit();
  assert.equal(closed, true);
  assert.equal(blob.size, 5);
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4, 5]);
});

test('OPFS staging fails fast when Web Locks rejects or is unavailable', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const timeout = () => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('staging_hung')), 1000);
    timer.unref?.();
  });
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        storage: { async getDirectory() { return {}; } },
        locks: { request: async () => { throw new Error('denied'); } },
      },
    });
    await assert.rejects(
      Promise.race([openStagingStore(), timeout()]),
      (err) => err instanceof StorageError && err.code === 'unavailable',
    );
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { storage: { async getDirectory() { return {}; } } },
    });
    await assert.rejects(
      Promise.race([openStagingStore(), timeout()]),
      (err) => err instanceof StorageError && err.code === 'unavailable',
    );
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
  }
});
