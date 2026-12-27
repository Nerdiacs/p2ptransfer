import test from 'node:test';
import assert from 'node:assert/strict';
import { saveBlobFile } from '../src/app/save.js';

test('File System Access save streams verified bytes and reports progress', async (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const written = [];
  const state = { name: '', closed: false, aborted: false, created: 0 };
  globalThis.window = {
    showSaveFilePicker: async ({ suggestedName }) => {
      state.name = suggestedName;
      return {
        createWritable: async () => {
          state.created += 1;
          return {
            write: async (chunk) => { written.push(Buffer.from(new Uint8Array(chunk))); },
            close: async () => { state.closed = true; },
            abort: async () => { state.aborted = true; },
          };
        },
      };
    },
  };
  const progress = [];
  const blob = new Blob([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
  const result = await saveBlobFile(blob, 'safe.bin', { onProgress: (value) => progress.push(value) });
  assert.deepEqual(result, { status: 'saved' });
  assert.equal(state.name, 'safe.bin');
  assert.equal(state.created, 1);
  assert.equal(state.closed, true);
  assert.equal(state.aborted, false);
  assert.deepEqual(Buffer.concat(written), Buffer.from([1, 2, 3, 4, 5]));
  assert.deepEqual(progress, [1]);
});

test('picker cancellation does not create a destination or report saved', async (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  globalThis.window = {
    showSaveFilePicker: async () => {
      const err = new Error('cancelled');
      err.name = 'AbortError';
      throw err;
    },
  };
  const result = await saveBlobFile(new Blob(['data']), 'cancelled.bin');
  assert.deepEqual(result, { status: 'cancelled' });
});

test('copy failure aborts the partial destination and rejects', async (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  let aborted = false;
  let closed = false;
  globalThis.window = {
    showSaveFilePicker: async () => ({
      createWritable: async () => ({
        write: async () => { throw new DOMException('disk full', 'QuotaExceededError'); },
        close: async () => { closed = true; },
        abort: async () => { aborted = true; },
      }),
    }),
  };
  await assert.rejects(() => saveBlobFile(new Blob(['data']), 'failed.bin'), /disk full/);
  assert.equal(aborted, true);
  assert.equal(closed, false);
});
