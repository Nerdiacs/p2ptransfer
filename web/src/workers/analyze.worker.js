// Local metadata analysis, stripping and Merkle hashing. Runs off the main thread;
// bytes returned to it never leave the browser.
import { sanitizeFilename } from '../core/manifest.js';
import { computeMerkleRoot, computeMerkleRootFromBytes, rootToB64 } from '../core/merkle.js';
import { MAX_INSPECT_BYTES, detectFormat, extensionMatches, processFormat } from '../strip/index.js';

function normalizeError(err, fallback) {
  if (err && typeof err.message === 'string' && /^[a-z0-9_]{1,48}$/.test(err.message)) return err.message;
  return fallback;
}

async function analyze(msg) {
  const { id, file } = msg;
  if (!(file instanceof Blob)) throw new Error('bad_file');
  const strip = Boolean(msg.strip);
  const sourceName = typeof msg.name === 'string' ? msg.name : typeof file.name === 'string' ? file.name : 'file';
  const name = sanitizeFilename(sourceName);
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  const format = detectFormat(head);
  const supported = format !== 'unknown';
  const extMismatch = supported && !extensionMatches(format, name);
  let eligible = supported;

  const finish = async ({ output, rootBytes = null, sourceHash = null, inspected, needsAck, error, entries, notes, eligibleValue = eligible }) => {
    const root = rootToB64(rootBytes ? await computeMerkleRootFromBytes(rootBytes) : await computeMerkleRoot(output));
    const finalNotes = [...new Set(notes || [])];
    if (extMismatch) finalNotes.push('extensionMismatch');
    return {
      requestId: msg.requestId, id, ok: true, name, size: output.size, root,
      sourceHash: sourceHash || root,
      blob: output, inspected, needsAck, format, supported, eligible: eligibleValue,
      strip, error: error || null, entries: entries || [], notes: finalNotes,
    };
  };

  if (!supported) {
    return finish({
      output: file, inspected: false, needsAck: true, notes: ['unsupported'],
      eligibleValue: false,
    });
  }
  if (file.size > MAX_INSPECT_BYTES) {
    return finish({
      output: file, inspected: false, needsAck: true, notes: ['tooLarge'],
      eligibleValue: false,
    });
  }

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    if (!strip) return finish({ output: file, inspected: false, needsAck: false, notes: ['readFailedKept'], eligibleValue: false });
    throw new Error('read_failed');
  }

  let sourceHash = null;
  if (strip) {
    const known = typeof msg.sourceHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(msg.sourceHash)
      ? msg.sourceHash
      : null;
    sourceHash = known || rootToB64(await computeMerkleRootFromBytes(bytes));
  }

  let result;
  try {
    result = processFormat(bytes, format, strip);
  } catch (err) {
    const code = normalizeError(err, 'malformed');
    if (!strip) {
      return finish({
        output: file, rootBytes: bytes, inspected: false, needsAck: false,
        notes: ['malformedKept'], error: code,
      });
    }
    return { requestId: msg.requestId, id, ok: false, error: code, format, supported, eligible, sourceHash };
  }

  const notes = [...result.report.notes];
  if (!result.report.entries.length) notes.push('noSensitiveFound');
  if (!strip) {
    return finish({
      output: file, rootBytes: bytes, inspected: true, needsAck: false,
      entries: result.report.entries, notes,
    });
  }
  return finish({
    output: new Blob([result.output], { type: 'application/octet-stream' }),
    rootBytes: result.output, sourceHash, inspected: true, needsAck: false,
    entries: result.report.entries, notes,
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
      supported: false, eligible: false,
    });
  }
};
