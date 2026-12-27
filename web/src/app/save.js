// Save a verified local Blob/File. Prefers the File System Access API so large
// staged files stream straight to a chosen destination without an in-memory
// copy; otherwise hands the Blob/File to the browser's native download flow.
import { downloadBlob } from './chrome.js';

const COPY_CHUNK = 8 * 1024 * 1024;

function aborted(signal) {
  return Boolean(signal && signal.aborted);
}

export async function saveBlobFile(blob, filename, { onProgress, signal } = {}) {
  if (!(blob instanceof Blob)) throw new Error('not_a_file');
  if (aborted(signal)) return { status: 'cancelled' };
  const picker = typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function'
    ? window.showSaveFilePicker.bind(window)
    : null;
  const fallback = () => {
    downloadBlob(blob, filename);
    onProgress?.(1);
    return { status: 'started' };
  };
  if (!picker) return fallback();
  let handle = null;
  try {
    handle = await picker({ suggestedName: filename });
  } catch (err) {
    if (err && err.name === 'AbortError') return { status: 'cancelled' };
    // Missing activation, permissions policy, or an unavailable picker: use
    // the browser's normal download flow rather than leaving Save inert.
    return fallback();
  }
  if (aborted(signal)) return { status: 'cancelled' };
  let writable = null;
  let lastPercent = -1;
  try {
    writable = await handle.createWritable();
    let offset = 0;
    while (offset < blob.size) {
      if (aborted(signal)) throw new DOMException('aborted', 'AbortError');
      const end = Math.min(blob.size, offset + COPY_CHUNK);
      await writable.write(await blob.slice(offset, end).arrayBuffer());
      offset = end;
      const fraction = blob.size > 0 ? offset / blob.size : 1;
      const percent = Math.floor(fraction * 100);
      if (percent !== lastPercent) {
        lastPercent = percent;
        onProgress?.(fraction);
      }
    }
    await writable.close();
    writable = null;
    if (lastPercent !== 100) onProgress?.(1);
    return { status: 'saved' };
  } catch (err) {
    if (writable) {
      try { await writable.abort(); } catch { /* file may already be unusable */ }
    }
    if (err && err.name === 'AbortError') return { status: 'cancelled' };
    throw err;
  }
}
