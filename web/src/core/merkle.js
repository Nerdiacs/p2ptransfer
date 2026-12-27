// Streaming SHA-256 Merkle root. Web Crypto has no incremental digest API, so
// input is hashed as 1 MiB leaves without holding the whole file in memory.
import { concatBytes, utf8, writeU64be } from './encoding.js';
import { sha256 } from './crypto.js';

const LEAF_BYTES = 1024 * 1024;
const LEAF_DOMAIN = concatBytes(utf8('p2ptransfer/v2/merkle-leaf'), new Uint8Array([0]));
const NODE_DOMAIN = concatBytes(utf8('p2ptransfer/v2/merkle-node'), new Uint8Array([0]));
const EMPTY_DOMAIN = concatBytes(utf8('p2ptransfer/v2/merkle-empty'), new Uint8Array([0]));

export function rootToB64(root) {
  let binary = '';
  for (const b of root) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Incremental root used by the receiver, the worker and Blob streaming.
export class MerkleAccumulator {
  constructor(expectedSize) {
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new Error('invalid expected size');
    this.expectedSize = expectedSize;
    this.total = 0;
    this.leaves = [];
    this.leafIndex = 0;
    this.leafBytes = 0;
    this.leaf = null;
  }

  async _leafHash(bytes, length) {
    const prefix = new Uint8Array(16);
    writeU64be(prefix, 0, this.leafIndex);
    writeU64be(prefix, 8, length);
    const hash = await sha256(concatBytes(LEAF_DOMAIN, prefix, bytes.subarray(0, length)));
    this.leaves.push(hash);
    this.leafIndex += 1;
    this.leafBytes = 0;
  }

  async update(chunk) {
    if (!(chunk instanceof Uint8Array)) throw new Error('chunk must be bytes');
    if (chunk.length > this.expectedSize - this.total) throw new Error('merkle input overflow');
    let offset = 0;
    while (offset < chunk.length) {
      // Full leaves aligned at a chunk boundary can be hashed zero-copy.
      if (this.leafBytes === 0 && chunk.length - offset >= LEAF_BYTES) {
        const view = chunk.subarray(offset, offset + LEAF_BYTES);
        offset += LEAF_BYTES;
        this.total += LEAF_BYTES;
        await this._leafHash(view, LEAF_BYTES);
        continue;
      }
      if (!this.leaf) this.leaf = new Uint8Array(LEAF_BYTES);
      const take = Math.min(LEAF_BYTES - this.leafBytes, chunk.length - offset);
      this.leaf.set(chunk.subarray(offset, offset + take), this.leafBytes);
      this.leafBytes += take;
      offset += take;
      this.total += take;
      if (this.leafBytes === LEAF_BYTES) await this._leafHash(this.leaf, LEAF_BYTES);
    }
  }

  async finalize() {
    if (this.total !== this.expectedSize) throw new Error('merkle input incomplete');
    if (this.expectedSize === 0) return sha256(EMPTY_DOMAIN);
    if (this.leafBytes > 0) await this._leafHash(this.leaf, this.leafBytes);
    this.leaf = null;
    let level = this.leaves;
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        if (i + 1 < level.length) next.push(await sha256(concatBytes(NODE_DOMAIN, level[i], level[i + 1])));
        else next.push(level[i]);
      }
      level = next;
    }
    return level[0];
  }
}

export async function computeMerkleRootFromBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('expected bytes');
  const accumulator = new MerkleAccumulator(bytes.length);
  await accumulator.update(bytes);
  return accumulator.finalize();
}

export async function computeMerkleRoot(blob) {
  if (!(blob instanceof Blob)) throw new Error('expected Blob');
  const accumulator = new MerkleAccumulator(blob.size);
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await accumulator.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return accumulator.finalize();
}
