// Guest-only Save-operation state for verified file rows.
import { saveBlobFile } from './save.js';
import { updateSaveAction } from '../preview/entry-actions.js';

const ERROR_RESET_MS = 4500;

export class FileSaver {
  constructor({ root, lookup, onDownloaded = () => {}, onSaveSettled = () => {} }) {
    this.root = root;
    this.lookup = lookup;
    this.onDownloaded = onDownloaded;
    this.onSaveSettled = onSaveSettled;
    this.states = new Map();
    this.aborts = new Map();
    this.timers = new Map();
    this.saved = new Set();
  }

  get(fileId) {
    return this.states.get(fileId);
  }

  isSaving(fileId) {
    return this.states.get(fileId)?.status === 'saving';
  }

  clear() {
    for (const controller of this.aborts.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.aborts.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.states.clear();
    this.saved.clear();
  }

  _update(fileId, entry, state) {
    updateSaveAction(this.root, fileId, entry.name, true, state);
  }

  _set(fileId, entry, state, resetAfter = 0) {
    const oldTimer = this.timers.get(fileId);
    if (oldTimer) clearTimeout(oldTimer);
    this.timers.delete(fileId);
    this.states.set(fileId, state);
    this._update(fileId, entry, state);
    if (resetAfter > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(fileId);
        if (!this.states.has(fileId)) return;
        const idle = { status: 'idle', progress: 0 };
        this.states.set(fileId, idle);
        this._update(fileId, entry, idle);
      }, resetAfter);
      this.timers.set(fileId, timer);
    }
  }

  // The Save all control uses native downloads directly; reflect that in the
  // per-entry state so every triggered row shows the same persistent Saved state.
  markSaved(fileId) {
    const entry = this.lookup(fileId);
    if (!entry || !(entry.blob instanceof Blob)) return false;
    if (this.states.get(fileId)?.status === 'saving') return false;
    const previous = this.aborts.get(fileId);
    if (previous) previous.abort();
    this.saved.add(fileId);
    this._set(fileId, entry, { status: 'saved', progress: 1 });
    this.onDownloaded(fileId);
    return true;
  }

  async save(fileId) {
    const entry = this.lookup(fileId);
    if (!entry || !(entry.blob instanceof Blob)) return;
    if (this.states.get(fileId)?.status === 'saving') return;
    const wasSaved = this.saved.has(fileId);
    const previous = this.aborts.get(fileId);
    if (previous) previous.abort();
    const controller = new AbortController();
    this.aborts.set(fileId, controller);
    this._set(fileId, entry, { status: 'saving', progress: 0 });
    let outcome = 'cancelled';
    try {
      const result = await saveBlobFile(entry.blob, entry.name, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (this.aborts.get(fileId) !== controller) return;
          const state = this.states.get(fileId);
          if (state?.status !== 'saving') return;
          state.progress = progress;
          this._update(fileId, entry, state);
        },
      });
      if (this.aborts.get(fileId) !== controller) return;
      if (result.status === 'saved' || result.status === 'started') {
        outcome = 'downloaded';
        this.saved.add(fileId);
        this._set(fileId, entry, { status: 'saved', progress: 1 });
      } else if (wasSaved) {
        this._set(fileId, entry, { status: 'saved', progress: 1 });
      } else {
        this._set(fileId, entry, { status: 'idle', progress: 0 });
      }
      if (outcome === 'downloaded') this.onDownloaded(fileId);
    } catch {
      if (this.aborts.get(fileId) !== controller) return;
      outcome = 'error';
      if (wasSaved) {
        this._set(fileId, entry, { status: 'saved', progress: 1 });
      } else {
        this._set(fileId, entry, { status: 'error', progress: 0 }, ERROR_RESET_MS);
      }
    } finally {
      if (this.aborts.get(fileId) === controller) this.aborts.delete(fileId);
      this.onSaveSettled(fileId, outcome);
    }
  }
}
