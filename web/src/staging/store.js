// Session-scoped receiver staging. Only authenticated plaintext file bytes are
// written here; names, manifests, keys and SAS never reach this module.
import { bytesToHex, randomBytes } from '../core/encoding.js';

export class StorageError extends Error {
  constructor(code, cause) {
    super(code);
    this.name = 'StorageError';
    this.code = code;
    this.cause = cause;
  }
}

const STAGE_ROOT = 'p2ptransfer-staging';

function lockName(sessionId) {
  return `p2ptransfer-staging-${sessionId}`;
}

function locksAvailable() {
  return typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function';
}

async function acquireSessionLock(sessionId) {
  let enteredResolve;
  let enteredReject;
  const entered = new Promise((resolve, reject) => {
    enteredResolve = resolve;
    enteredReject = reject;
  });
  let releaseHold;
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  let granted = false;
  const pending = navigator.locks.request(lockName(sessionId), () => {
    granted = true;
    enteredResolve();
    return hold;
  }).catch((err) => {
    if (!granted) enteredReject(err);
  });
  try {
    await entered;
  } catch (err) {
    throw new StorageError('unavailable', err);
  }
  return async () => {
    releaseHold();
    await pending;
  };
}

async function cleanupStale(stageRoot, ownId) {
  if (!locksAvailable() || typeof stageRoot.keys !== 'function') return;
  const names = [];
  for await (const name of stageRoot.keys()) {
    if (name !== ownId) names.push(name);
  }
  for (const name of names) {
    try {
      await navigator.locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        try { await stageRoot.removeEntry(name, { recursive: true }); } catch { /* best effort */ }
      });
    } catch {
      // A session directory that cannot be cleaned now is retried on a later visit.
    }
  }
}

export class OpfsFileSink {
  constructor(store, fileId, size) {
    this.store = store;
    this.size = size;
    this.name = `f-${fileId}.bin`;
    this.handle = null;
    this.writable = null;
    this.offset = 0;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.closed = false;
    this.broken = false;
    this.committed = false;
  }

  async open() {
    try {
      this.handle = await this.store.dir.getFileHandle(this.name, { create: true });
      this.writable = await this.handle.createWritable({ keepExistingData: false });
    } catch (err) {
      this.broken = true;
      throw new StorageError('storage_open', err);
    }
  }

  async append(chunk) {
    if (this.closed || this.broken || !this.writable) throw new StorageError('storage_state');
    if (!(chunk instanceof Uint8Array)) throw new StorageError('storage_chunk');
    if (this.offset + chunk.length > this.size) throw new StorageError('storage_overflow');
    this.buffer.push(chunk);
    this.bufferedBytes += chunk.length;
    this.offset += chunk.length;
  }

  async flush() {
    if (this.closed || this.broken || !this.writable) throw new StorageError('storage_state');
    if (this.bufferedBytes === 0) return;
    const parts = this.buffer;
    const data = new Uint8Array(this.bufferedBytes);
    let pos = 0;
    for (const part of parts) {
      data.set(part, pos);
      pos += part.length;
    }
    try {
      await this.writable.write(data);
    } catch (err) {
      this.broken = true;
      this.buffer = [];
      this.bufferedBytes = 0;
      throw new StorageError('storage_write', err);
    }
    this.buffer = [];
    this.bufferedBytes = 0;
  }

  async commit() {
    if (this.closed || this.broken || !this.writable) throw new StorageError('storage_state');
    try {
      await this.flush();
      await this.writable.close();
      this.writable = null;
      const file = await this.handle.getFile();
      if (file.size !== this.size) throw new StorageError('storage_size');
      this.committed = true;
      this.closed = true;
      // Blob parts are references; this adds the download media type without
      // materializing the staged bytes in JavaScript memory.
      return new Blob([file], { type: 'application/octet-stream' });
    } catch (err) {
      this.broken = true;
      if (err instanceof StorageError) throw err;
      throw new StorageError('storage_finalize', err);
    }
  }

  async discard() {
    if (this.closed && !this.committed) {
      this.store?.releaseSink?.(this);
      return;
    }
    this.closed = true;
    this.buffer = [];
    this.bufferedBytes = 0;
    const writable = this.writable;
    this.writable = null;
    if (writable) {
      try { await writable.abort(); } catch { /* already failed or closed */ }
    }
    await this.store.removeFile(this.name);
    this.store?.releaseSink?.(this);
  }
}

class StagingStore {
  constructor(stageRoot, dir, id, releaseLock) {
    this.stageRoot = stageRoot;
    this.dir = dir;
    this.id = id;
    this.releaseLock = releaseLock;
    this.sinks = new Set();
    this.closed = false;
  }

  async createSink(fileId, size) {
    if (this.closed) throw new StorageError('storage_closed');
    if (!Number.isInteger(fileId) || fileId < 1 || !Number.isSafeInteger(size) || size < 0) {
      throw new StorageError('storage_args');
    }
    const sink = new OpfsFileSink(this, fileId, size);
    await sink.open();
    this.sinks.add(sink);
    return sink;
  }

  async removeFile(name) {
    try { await this.dir.removeEntry(name); } catch { /* missing or already removed */ }
  }

  releaseSink(sink) {
    this.sinks.delete(sink);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(Array.from(this.sinks, (sink) => sink.discard().catch(() => {})));
    this.sinks.clear();
    try { await this.stageRoot.removeEntry(this.id, { recursive: true }); } catch { /* best effort */ }
    try { await this.releaseLock(); } catch { /* ignore */ }
  }
}

/** Open a tab-session staging store. Throws when OPFS or its root is unavailable. */
export async function openStagingStore() {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : null;
  if (!storage || typeof storage.getDirectory !== 'function') throw new StorageError('unavailable');
  // Without Web Locks another tab cannot be excluded from stale cleanup, so
  // fall back to bounded memory staging instead of leaving plaintext directories
  // that no later visit will reclaim.
  if (!locksAvailable()) throw new StorageError('unavailable');
  const id = `s-${bytesToHex(randomBytes(16))}`;
  let releaseLock = () => Promise.resolve();
  try {
    releaseLock = await acquireSessionLock(id);
    const root = await storage.getDirectory();
    const stageRoot = await root.getDirectoryHandle(STAGE_ROOT, { create: true });
    const dir = await stageRoot.getDirectoryHandle(id, { create: true });
    const store = new StagingStore(stageRoot, dir, id, releaseLock);
    await cleanupStale(stageRoot, id);
    return store;
  } catch (err) {
    await releaseLock().catch(() => {});
    if (err instanceof StorageError) throw err;
    throw new StorageError('unavailable', err);
  }
}
