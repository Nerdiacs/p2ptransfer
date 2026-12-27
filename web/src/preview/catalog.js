// Allowlist of self-contained media types the runner may attempt to decode.
// Extension classification is intentionally local and never trusts claimed MIME.

const EXTENSIONS = new Map([
  // Raster images. SVG and other active/document formats are deliberately absent.
  ['jpg', 'image'], ['jpeg', 'image'], ['png', 'image'], ['gif', 'image'],
  ['webp', 'image'], ['avif', 'image'],
  // Audio containers commonly decoded by browsers.
  ['mp3', 'audio'], ['wav', 'audio'], ['ogg', 'audio'], ['oga', 'audio'],
  ['opus', 'audio'], ['m4a', 'audio'], ['aac', 'audio'], ['flac', 'audio'],
  // Video containers. Unsupported codecs fail at load time and remain skippable.
  ['mp4', 'video'], ['m4v', 'video'], ['webm', 'video'], ['ogv', 'video'],
  ['mov', 'video'], ['mkv', 'video'],
]);

export function previewKind(name) {
  if (typeof name !== 'string') return null;
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSIONS.get(ext) || null;
}

export function isPreviewKind(kind) {
  return kind === 'image' || kind === 'audio' || kind === 'video';
}

export function buildPreviewItems(items) {
  const out = [];
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!item || !(item.blob instanceof Blob)) continue;
    const kind = isPreviewKind(item.kind) ? item.kind : previewKind(item.name);
    if (!kind) continue;
    out.push({ id: item.id, name: item.name, blob: item.blob, kind });
  }
  return out;
}

export function previewNeighbor(items, currentId, delta) {
  const index = items.findIndex((item) => item.id === currentId);
  if (index < 0) return null;
  const next = index + delta;
  return next >= 0 && next < items.length ? items[next] : null;
}
