import test from 'node:test';
import assert from 'node:assert/strict';
import { previewKind, isPreviewKind, buildPreviewItems, previewNeighbor } from '../src/preview/catalog.js';
import { createMemoryFileSink } from '../src/staging/memory.js';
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
  const blob = await sink.commit();
  assert.equal(blob.size, 5);
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4, 5]);
  await assert.rejects(() => sink.append(new Uint8Array([6])), /sink_closed/);
  const overflow = createMemoryFileSink(2);
  await assert.rejects(() => overflow.append(new Uint8Array([1, 2, 3])), /sink_overflow/);
  await overflow.discard();
});
