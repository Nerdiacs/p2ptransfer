import { b64uDecode, utf8 } from './encoding.js';

const MAX_NAME_BYTES = 200;
const EXT_MAX_BYTES = 24;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function utf8Length(text) {
  return utf8(text).length;
}

function truncateUtf8(text, maxBytes) {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = utf8Length(ch);
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

// Canonical, cross-platform-safe basename. Hosts and guests both apply this;
// the guest rejects manifests whose names are not already canonical.
export function sanitizeFilename(input) {
  if (typeof input !== 'string') return 'file';
  let name = input.normalize('NFC');
  const parts = name.split(/[\\/]/);
  name = parts[parts.length - 1] ?? '';
  // Remove control, format (including bidi/zero-width), and line separator code points.
  name = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
  name = name.replace(/[<>:"|?*]/g, '_');
  name = name.trim().replace(/[. ]+$/g, '');
  if (name === '' || name === '.' || name === '..') return 'file';
  const firstDot = name.indexOf('.');
  const stem = firstDot === -1 ? name : name.slice(0, firstDot);
  if (RESERVED.test(stem)) name = `_${name}`;
  if (utf8Length(name) > MAX_NAME_BYTES) {
    const dot = name.lastIndexOf('.');
    let ext = dot > 0 ? name.slice(dot) : '';
    if (utf8Length(ext) > EXT_MAX_BYTES) ext = '';
    const base = ext ? name.slice(0, dot) : name;
    const cut = truncateUtf8(base, MAX_NAME_BYTES - utf8Length(ext)).replace(/[. ]+$/g, '');
    name = (cut || 'file') + ext;
  }
  name = name.trim().replace(/[. ]+$/g, '');
  if (name === '' || name === '.' || name === '..') return 'file';
  return name;
}

export const MANIFEST_LIMITS = Object.freeze({
  maxFiles: 32,
  maxNameBytes: MAX_NAME_BYTES,
  maxSafeInteger: Number.MAX_SAFE_INTEGER,
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

// Validates an untrusted manifest and returns a fresh canonical object.
// Throws an Error with a stable code for the UI.
export function validateManifest(value) {
  const fail = (code) => {
    const err = new Error(code);
    err.code = code;
    throw err;
  };
  if (!isRecord(value) || !exactKeys(value, ['t', 'files']) || value.t !== 'manifest') fail('manifest_invalid');
  if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > MANIFEST_LIMITS.maxFiles) fail('manifest_files');
  const seen = new Set();
  const files = value.files.map((f, index) => {
    if (!isRecord(f) || !exactKeys(f, ['id', 'name', 'size', 'root'])) fail('manifest_file');
    if (!Number.isInteger(f.id) || f.id < 1 || f.id > MANIFEST_LIMITS.maxFiles || seen.has(f.id)) fail('manifest_id');
    seen.add(f.id);
    if (typeof f.name !== 'string' || utf8Length(f.name) > MANIFEST_LIMITS.maxNameBytes || sanitizeFilename(f.name) !== f.name) fail('manifest_name');
    if (!Number.isSafeInteger(f.size) || f.size < 0) fail('manifest_size');
    const root = typeof f.root === 'string' ? b64uDecode(f.root) : null;
    if (!root || root.length !== 32) fail('manifest_root');
    return { id: f.id, name: f.name, size: f.size, root: f.root };
  });
  return { t: 'manifest', files };
}

export function manifestTotalSize(manifest) {
  return manifest.files.reduce((sum, f) => sum + f.size, 0);
}
