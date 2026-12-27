// Strict wire-message schemas shared by host/guest session state machines.
// Validation is pure: callers own state transitions and error handling.
import { MAX_FILES, MAX_MANIFEST_REV, validateFileStateEntry } from '../core/manifest.js';
import { ProtocolError } from '../core/errors.js';

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function exactKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(obj, key));
}

function fail(code) {
  throw new ProtocolError(code);
}

function uint(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validRev(value, min = 1) {
  return Number.isInteger(value) && value >= min && value <= MAX_MANIFEST_REV;
}

export function validateResumeState(msg) {
  if (!exactKeys(msg, ['t', 'accepted', 'rev', 'files']) || typeof msg.accepted !== 'boolean'
    || !validRev(msg.rev, 0) || !Array.isArray(msg.files) || msg.files.length > MAX_FILES) fail('resume_state');
}

export function validateManifestOk(msg) {
  if (!exactKeys(msg, ['t', 'rev']) || !validRev(msg.rev)) fail('manifest_ok_format');
}

export function validateManifestUpdateOk(msg) {
  if (!exactKeys(msg, ['t', 'rev', 'files']) || !validRev(msg.rev) || !Array.isArray(msg.files) || msg.files.length > MAX_FILES) {
    fail('manifest_update_format');
  }
}

export function validateStateEntries(list) {
  if (!Array.isArray(list) || list.length > MAX_FILES) fail('resume_files');
  const seen = new Set();
  const entries = [];
  for (const raw of list) {
    let entry;
    try {
      entry = validateFileStateEntry(raw);
    } catch {
      fail('resume_files');
    }
    if (seen.has(entry.id)) fail('resume_files');
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

export function validateStateList(list, manifest) {
  const entries = validateStateEntries(list);
  if (entries.length !== manifest.files.length) fail('resume_files');
  const states = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const meta = manifest.files[i];
    if (entry.id !== meta.id || entry.bytes > meta.size) fail('resume_files');
    if (entry.verified && entry.bytes !== meta.size) fail('resume_files');
    states.set(meta.id, { bytes: entry.verified ? meta.size : entry.bytes, epoch: entry.epoch, verified: entry.verified });
  }
  return states;
}

export function validateAck(msg) {
  if (!exactKeys(msg, ['t', 'fileId', 'epoch', 'next', 'bytes'])) fail('ack_format');
  if (!uint(msg.fileId) || msg.fileId < 1 || !uint(msg.epoch) || msg.epoch > 0xffffffff || !uint(msg.next) || !uint(msg.bytes)) fail('ack_format');
}

export function validateFileDone(msg) {
  if (!exactKeys(msg, ['t', 'fileId', 'epoch']) || !uint(msg.fileId) || msg.fileId < 1 || !uint(msg.epoch) || msg.epoch > 0xffffffff) fail('file_done_format');
}

export function validateFileRequest(msg) {
  if (!exactKeys(msg, ['t', 'fileId']) || !uint(msg.fileId) || msg.fileId < 1 || msg.fileId > 0xffffffff) {
    fail('file_request_format');
  }
}
