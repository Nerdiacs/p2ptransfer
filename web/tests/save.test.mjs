import test from 'node:test';
import assert from 'node:assert/strict';
import { saveBlobFile } from '../src/app/save.js';
import { FileSaver } from '../src/app/file-saver.js';

function fakeSaveButton() {
  const classes = new Set();
  return {
    disabled: false,
    textContent: '',
    title: '',
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    setAttribute() {},
  };
}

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

test('FileSaver keeps Saved after re-download cancellation and allows another save', async (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  let pickerOutcome = 'save';
  globalThis.window = {
    showSaveFilePicker: async ({ suggestedName }) => {
      if (pickerOutcome === 'cancel') {
        const err = new Error('cancelled');
        err.name = 'AbortError';
        throw err;
      }
      return {
        suggestedName,
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {},
        }),
      };
    },
  };
  const button = fakeSaveButton();
  const downloaded = [];
  const settled = [];
  const rowStates = [];
  const entry = { name: 'safe.bin', blob: new Blob([new Uint8Array([1, 2, 3])]) };
  const saver = new FileSaver({
    root: { querySelectorAll: (selector) => (selector === '[data-save-id="1"]' ? [button] : []) },
    lookup: (id) => (id === 1 ? entry : null),
    onDownloaded: (id) => downloaded.push(id),
    onSaveSettled: (id, outcome) => settled.push([id, outcome]),
    onStateChange: (id, state) => rowStates.push([id, state.status]),
  });
  await saver.save(1);
  assert.equal(saver.get(1).status, 'saved');
  assert.equal(button.textContent, 'Saved');
  assert.equal(button.disabled, false);
  assert.equal(button.classList.contains('is-saved'), true);
  assert.deepEqual(downloaded, [1]);
  assert.deepEqual(rowStates, [[1, 'saving'], [1, 'saved']]);

  pickerOutcome = 'cancel';
  await saver.save(1);
  assert.equal(saver.get(1).status, 'saved', 'a cancelled re-download keeps the cached Saved state');
  assert.equal(button.textContent, 'Saved');
  assert.equal(button.disabled, false);
  assert.equal(settled.at(-1)[1], 'cancelled');
  assert.equal(downloaded.length, 1);
  saver.clear();
  assert.equal(saver.get(1), undefined);
  assert.equal(saver.saved.size, 0);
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

test('FileSaver prepares a destination before transfer and writes only after verification', async (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  let pickerCalls = 0;
  const written = [];
  let closed = false;
  globalThis.window = {
    showSaveFilePicker: async () => {
      pickerCalls += 1;
      return {
        createWritable: async () => ({
          write: async (chunk) => { written.push(Buffer.from(new Uint8Array(chunk))); },
          close: async () => { closed = true; },
          abort: async () => {},
        }),
      };
    },
  };
  const button = fakeSaveButton();
  const entry = { name: 'video.mp4', blob: null };
  const saver = new FileSaver({
    root: { querySelectorAll: (selector) => (selector === '[data-save-id="1"]' ? [button] : []) },
    lookup: (id) => (id === 1 ? entry : null),
  });
  const destination = await saver.prepare(1);
  assert.equal(destination.status, 'handle');
  assert.equal(pickerCalls, 1);
  assert.equal(written.length, 0, 'choosing a destination must not write the file');
  entry.blob = new Blob([new Uint8Array([4, 5, 6])]);
  await saver.save(1);
  assert.equal(pickerCalls, 1, 'the prepared destination is used without another prompt');
  assert.equal(closed, true);
  assert.deepEqual(Buffer.concat(written), Buffer.from([4, 5, 6]));
  assert.equal(button.textContent, 'Saved');
});
