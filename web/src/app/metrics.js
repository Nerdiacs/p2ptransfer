// Local-only aggregate metrics used by UI/chrome and the background. Nothing
// here is ever sent over the relay. File names are reduced to a coarse class.
export const FILE_KINDS = ['image', 'document', 'media', 'archive', 'other'];

const EXTENSIONS = {
  image: new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'heic', 'avif', 'tif', 'tiff']),
  document: new Set(['pdf', 'doc', 'docx', 'txt', 'md', 'rtf', 'odt', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'ods']),
  media: new Set(['mp3', 'wav', 'flac', 'ogg', 'm4a', 'mp4', 'mov', 'mkv', 'webm', 'avi']),
  archive: new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']),
};

export function fileKind(name) {
  const text = typeof name === 'string' ? name : '';
  const dot = text.lastIndexOf('.');
  if (dot < 0 || dot === text.length - 1) return 'other';
  const ext = text.slice(dot + 1).toLowerCase();
  for (const kind of ['image', 'document', 'media', 'archive']) {
    if (EXTENSIONS[kind].has(ext)) return kind;
  }
  return 'other';
}

export function emptyTypeMix() {
  return { image: 0, document: 0, media: 0, archive: 0, other: 0 };
}

export function summarizeFiles(files) {
  const typeMix = emptyTypeMix();
  let totalBytes = 0;
  let count = 0;
  for (const f of files || []) {
    if (!f) continue;
    count += 1;
    const size = Number.isFinite(f.size) ? Math.max(0, f.size) : 0;
    totalBytes += size;
    typeMix[fileKind(f.name)] += 1;
  }
  return { count, totalBytes, typeMix };
}

// Combine per-client states for one shared file. Clients that have not started
// that file are passed with started=false and excluded from the denominator.
export function aggregateFileProgress(size, states) {
  const list = (Array.isArray(states) ? states : []).filter((state) => state && state.started);
  if (!list.length) return { ratio: 0, done: 0, total: 0, downloading: false };
  let sum = 0;
  let done = 0;
  let downloading = false;
  for (const state of list) {
    if (state.complete) {
      sum += 1;
      done += 1;
    } else if (Number.isFinite(size) && size > 0) {
      const bytes = Number.isFinite(state.bytes) ? Math.max(0, state.bytes) : 0;
      sum += Math.min(1, bytes / size);
    }
    if (state.downloading) downloading = true;
  }
  return { ratio: Math.max(0, Math.min(1, sum / list.length)), done, total: list.length, downloading };
}

export class SpeedMeter {

  constructor({ windowMs = 3000 } = {}) {
    this.windowMs = Math.max(250, windowMs);
    this.samples = [];
    this.rate = 0;
  }

  reset() {
    this.samples = [];
    this.rate = 0;
  }

  /** Feed cumulative bytes at a timestamp (ms) and return smoothed bytes/s. */
  sample(bytes, now) {
    if (!Number.isFinite(bytes) || !Number.isFinite(now)) return this.rate;
    const sample = { bytes: Math.max(0, bytes), now };
    this.samples.push(sample);
    const cutoff = now - this.windowMs;
    while (this.samples.length > 1 && this.samples[0].now < cutoff) this.samples.shift();
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dt = (last.now - first.now) / 1000;
    if (this.samples.length < 2 || dt < 0.08 || last.bytes < first.bytes) return this.rate;
    const raw = (last.bytes - first.bytes) / dt;
    this.rate = this.rate > 0 ? this.rate * 0.65 + raw * 0.35 : raw;
    return this.rate;
  }
}
