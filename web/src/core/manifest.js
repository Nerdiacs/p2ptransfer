import { b64uDecode, utf8 } from './encoding.js';

const MAX_NAME_BYTES = 200;
const EXT_MAX_BYTES = 24;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export const MAX_FILES = 32;
export const MAX_FILE_ID = 0xffffffff;
export const MAX_MANIFEST_REV = 0xffffffff;
// Hard session data ceilings. Both sides enforce these before accepting a
// manifest; padding adds bounded per-file decoys on top of the declared size.
export const MAX_FILE_BYTES = 256 * 1024 * 1024 * 1024; // 256 GiB
export const MAX_MANIFEST_BYTES = 512 * 1024 * 1024 * 1024; // 512 GiB

function toWellFormed(text) {
  if (typeof text.toWellFormed === 'function') return text.toWellFormed();
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 1;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += text[i];
    }
  }
  return out;
}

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

function truncateName(text) {
  if (utf8Length(text) <= MAX_NAME_BYTES) return text;
  const dot = text.lastIndexOf('.');
  let ext = dot > 0 ? text.slice(dot) : '';
  if (utf8Length(ext) > EXT_MAX_BYTES) ext = '';
  const base = ext ? text.slice(0, dot) : text;
  const cut = truncateUtf8(base, MAX_NAME_BYTES - utf8Length(ext)).replace(/[. ]+$/g, '');
  return (cut || 'file') + ext;
}

function isReservedName(text) {
  const firstDot = text.indexOf('.');
  return RESERVED.test(firstDot === -1 ? text : text.slice(0, firstDot));
}

function boundName(text) {
  let name = truncateName(text.trim().replace(/[. ]+$/g, ''));
  // Truncation can expose a reserved stem (CONxxxxxx.txt becomes CON.txt).
  // Reserve room for the escaping prefix and truncate again if necessary.
  if (isReservedName(name)) name = truncateName(`_${name}`);
  return name.trim().replace(/[. ]+$/g, '');
}

// Canonical, cross-platform-safe basename. Hosts and guests both apply this;
// the guest rejects manifests whose names are not already canonical.
export function sanitizeFilename(input) {
  if (typeof input !== 'string') return 'file';
  let name = toWellFormed(input).normalize('NFC');
  const parts = name.split(/[\\/]/);
  name = parts[parts.length - 1] ?? '';
  // Remove control, format (including bidi/zero-width), and line separator code points.
  name = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
  name = name.replace(/[<>:"|?*]/g, '_');
  name = name.trim().replace(/[. ]+$/g, '');
  if (name === '' || name === '.' || name === '..') return 'file';
  name = boundName(name);
  if (!name || name === '.' || name === '..') return 'file';
  return name;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

function fail(code) {
  const err = new Error(code);
  err.code = code;
  throw err;
}

function parseManifest(value, type) {
  if (!isRecord(value) || !exactKeys(value, ['t', 'rev', 'files']) || value.t !== type) fail('manifest_invalid');
  if (!Number.isInteger(value.rev) || value.rev < 1 || value.rev > MAX_MANIFEST_REV) fail('manifest_rev');
  if (!Array.isArray(value.files) || value.files.length > MAX_FILES) fail('manifest_files');
  const seen = new Set();
  const files = value.files.map((f) => {
    if (!isRecord(f) || !exactKeys(f, ['id', 'name', 'size', 'root'])) fail('manifest_file');
    if (!Number.isInteger(f.id) || f.id < 1 || f.id > MAX_FILE_ID || seen.has(f.id)) fail('manifest_id');
    seen.add(f.id);
    if (typeof f.name !== 'string' || toWellFormed(f.name) !== f.name || utf8Length(f.name) > MAX_NAME_BYTES || sanitizeFilename(f.name) !== f.name) fail('manifest_name');
    if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > MAX_FILE_BYTES) fail('manifest_size');
    const root = typeof f.root === 'string' ? b64uDecode(f.root) : null;
    if (!root || root.length !== 32) fail('manifest_root');
    return { id: f.id, name: f.name, size: f.size, root: f.root };
  });
  let total = 0;
  for (const f of files) {
    total += f.size;
    if (!Number.isSafeInteger(total) || total > MAX_MANIFEST_BYTES) fail('manifest_size');
  }
  return { t: type, rev: value.rev, files };
}


// Validates an untrusted manifest and returns a fresh canonical object.
// Throws an Error with a stable code for the UI.
export function validateManifest(value) {
  return parseManifest(value, 'manifest');
}

// Validates an untrusted single entry used in resume/update state.
export function validateFileStateEntry(entry) {
  if (!isRecord(entry) || !exactKeys(entry, ['id', 'verified', 'bytes', 'epoch'])) fail('resume_files');
  if (!Number.isInteger(entry.id) || entry.id < 1 || entry.id > MAX_FILE_ID || typeof entry.verified !== 'boolean'
    || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
    || !Number.isInteger(entry.epoch) || entry.epoch < 0 || entry.epoch > 0xffffffff) {
    fail('resume_files');
  }
  return { id: entry.id, verified: entry.verified, bytes: entry.bytes, epoch: entry.epoch };
}

// Validates that next is a legal successor of previous: same revision rules,
// immutable metadata for surviving IDs, preserved order, and fresh IDs only
// appended at the end. highestSeen must include every file id ever seen in
// this session, including removed ones, so an id is never reused.
export function validateManifestTransition(previous, next, highestSeen = 0) {
  if (!Number.isInteger(next.rev) || next.rev <= previous.rev || next.rev > MAX_MANIFEST_REV) fail('manifest_rev');
  const prevById = new Map();
  let prevMax = 0;
  for (let i = 0; i < previous.files.length; i += 1) {
    const f = previous.files[i];
    prevById.set(f.id, { file: f, index: i });
    if (f.id > prevMax) prevMax = f.id;
  }
  const baseline = Math.max(highestSeen, prevMax);
  const nextIds = new Set(next.files.map((f) => f.id));
  let added = 0;
  let removed = 0;
  let lastPrevIndex = -1;
  let lastNewId = baseline;
  let sawNew = false;
  for (const f of next.files) {
    const prev = prevById.get(f.id);
    if (prev) {
      if (sawNew || prev.index <= lastPrevIndex) fail('manifest_order');
      if (f.name !== prev.file.name || f.size !== prev.file.size || f.root !== prev.file.root) fail('manifest_immutable');
      lastPrevIndex = prev.index;
    } else {
      if (f.id <= lastNewId) fail('manifest_reuse');
      sawNew = true;
      lastNewId = f.id;
      added += 1;
    }
  }
  for (const f of previous.files) if (!nextIds.has(f.id)) removed += 1;
  if (added === 0 && removed === 0) fail('manifest_unchanged');
  return { added, removed };
}

// Validates an untrusted manifest_update and returns a fresh canonical object.
export function validateManifestUpdate(value, previous, highestSeen = 0) {
  const update = parseManifest(value, 'manifest_update');
  validateManifestTransition(previous, { ...update, t: 'manifest' }, highestSeen);
  return update;
}
