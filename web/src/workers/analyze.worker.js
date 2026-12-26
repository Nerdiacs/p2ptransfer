// Local metadata analysis, stripping and Merkle hashing. Runs off the main thread;
// bytes returned to it never leave the browser.
import { sanitizeFilename } from '../core/manifest.js';
import { computeMerkleRoot, computeMerkleRootFromBytes, rootToB64 } from '../core/merkle.js';
import { CATEGORIES } from '../strip/report.js';
import { MAX_INSPECT_BYTES, detectFormat, extensionMatches, processFormat } from '../strip/index.js';

function safeStripMap(input) {
  const out = {};
  for (const category of CATEGORIES) out[category] = Boolean(input && input[category]);
  return out;
}

function normalizeError(err, fallback) {
  if (err && typeof err.message === 'string' && /^[a-z0-9_]{1,48}$/.test(err.message)) return err.message;
  return fallback;
}

async function analyze(msg) {
  const { id, file, mode, strip: requestedStrip } = msg;
  if (!(file instanceof Blob)) throw new Error('bad_file');
  const sourceName = typeof msg.name === 'string' ? msg.name : typeof file.name === 'string' ? file.name : 'file';
  const name = sanitizeFilename(sourceName);
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const format = detectFormat(head);
  const extMismatch = format !== 'unknown' && !extensionMatches(format, name);
  const keepAll = mode === 'keep';
  const strip = keepAll ? null : safeStripMap(requestedStrip);

  // When the bytes are already in memory (supported files), hash them directly
  // instead of streaming the output Blob back through the file API.
  const finish = async ({ output, rootBytes = null, inspected, needsAck, error, entries, notes }) => {
    const root = rootToB64(rootBytes ? await computeMerkleRootFromBytes(rootBytes) : await computeMerkleRoot(output));
    const finalNotes = [...new Set(notes || [])];
    if (extMismatch) finalNotes.push('extensionMismatch');
    return {
      requestId: msg.requestId, id, ok: true, name, size: output.size, root,
      blob: output, inspected, needsAck, format, error: error || null, entries: entries || [], notes: finalNotes,
    };
  };

  if (format === 'unknown') {
    return finish({ output: file, inspected: false, needsAck: !keepAll, notes: ['unsupported'] });
  }
  if (file.size > MAX_INSPECT_BYTES) {
    return finish({ output: file, inspected: false, needsAck: !keepAll, notes: ['tooLarge'] });
  }

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    if (keepAll) return finish({ output: file, inspected: false, needsAck: false, notes: ['readFailedKept'] });
    throw new Error('read_failed');
  }

  let result;
  try {
    result = processFormat(bytes, format, strip);
  } catch (err) {
    const code = normalizeError(err, 'malformed');
    if (keepAll) {
      // Keep-all is an explicit request for the untouched original.
      return finish({ output: file, rootBytes: bytes, inspected: false, needsAck: false, notes: ['malformedKept'], error: code });
    }
    return { requestId: msg.requestId, id, ok: false, error: code, format };
  }

  const notes = [...result.report.notes];
  if (!result.report.entries.length) notes.push('noSensitiveFound');
  if (keepAll) {
    return finish({ output: file, rootBytes: bytes, inspected: true, needsAck: false, entries: result.report.entries, notes });
  }
  return finish({
    output: new Blob([result.output], { type: 'application/octet-stream' }),
    rootBytes: result.output,
    inspected: true, needsAck: false, entries: result.report.entries, notes,
  });
}

self.onmessage = async (event) => {
  const msg = event.data;
  try {
    const result = await analyze(msg);
    self.postMessage(result);
  } catch (err) {
    self.postMessage({
      requestId: msg?.requestId, id: msg?.id, ok: false,
      error: normalizeError(err, 'analysis_failed'), format: 'unknown',
    });
  }
};
