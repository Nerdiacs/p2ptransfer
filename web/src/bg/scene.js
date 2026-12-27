// Pure mapping from aggregate app state to visual scene parameters. No DOM,
// no file names, no identifiers and no I/O. All values are clamped so a bad
// caller can never allocate unbounded geometry.
export const MODES = ['idle', 'waiting', 'verifying', 'connecting', 'transferring', 'paused', 'complete', 'error'];

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function finite(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function count(v, max = 1000) {
  return Math.floor(clamp(finite(v), 0, max));
}

export function buildScene(input = {}) {
  const mode = MODES.includes(input.mode) ? input.mode : 'idle';
  const files = count(input.files, 32);
  const bytes = clamp(finite(input.bytes), 0, Number.MAX_SAFE_INTEGER);
  const clients = count(input.clients, 20);
  const speed = clamp(finite(input.speed), 0, 1e12);
  const progress = clamp(finite(input.progress), 0, 1);

  const rawMix = input.typeMix && typeof input.typeMix === 'object' ? input.typeMix : {};
  const mix = {
    image: Math.max(0, finite(rawMix.image)),
    document: Math.max(0, finite(rawMix.document)),
    media: Math.max(0, finite(rawMix.media)),
    archive: Math.max(0, finite(rawMix.archive)),
    other: Math.max(0, finite(rawMix.other)),
  };
  const mixTotal = mix.image + mix.document + mix.media + mix.archive + mix.other;
  const mixShare = {};
  for (const key of ['image', 'document', 'media', 'archive', 'other']) {
    mixShare[key] = mixTotal > 0 ? mix[key] / mixTotal : key === 'other' ? 1 : 0;
  }

  return {
    mode,
    files,
    bytes,
    clients,
    progress,
    mix,
    mixShare,
    // Normalised, log-compressed drivers: growth is visible but bounded.
    fileScale: clamp(Math.log2(files + 1) / 5.1, 0, 1),
    sizeScale: clamp(Math.log10(bytes + 16) / 11, 0.08, 1),
    clientScale: clamp(Math.sqrt(clients) / Math.sqrt(20), 0, 1),
    speedScale: clamp(Math.log10(speed + 1) / 9, 0, 1),
    active: mode === 'transferring' || mode === 'connecting',
  };
}

export function sceneLaneCount(scene) {
  // Idle app views get a calm fixed composition; activity adds lanes per client
  // and per file, capped so geometry and drawing remain cheap.
  const base = scene.mode === 'idle' ? 5 : 4;
  const fromClients = scene.clients * 2;
  const fromFiles = Math.round(scene.fileScale * 6);
  return clamp(base + fromClients + fromFiles, 4, 28);
}

export function scenePulseCount(scene) {
  return clamp(8 + Math.round(scene.speedScale * 26) + Math.round(scene.fileScale * 8), 8, 48);
}
