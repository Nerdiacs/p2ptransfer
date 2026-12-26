// Streaming SHA-256 Merkle root. Web Crypto has no incremental digest API, so
// files are hashed as fixed-size leaves without loading the whole file at once.
import { concatBytes, utf8, writeU64be } from './encoding.js';
import { sha256 } from './crypto.js';

export const LEAF_BYTES = 1024 * 1024;
const LEAF_DOMAIN = concatBytes(utf8('p2pft/v1/merkle-leaf'), new Uint8Array([0]));
const NODE_DOMAIN = concatBytes(utf8('p2pft/v1/merkle-node'), new Uint8Array([0]));
const EMPTY_DOMAIN = concatBytes(utf8('p2pft/v1/merkle-empty'), new Uint8Array([0]));

export async function computeMerkleRoot(blob) {
  const size = blob.size;
  if (size === 0) return sha256(EMPTY_DOMAIN);
  let level = [];
  let index = 0;
  for (let offset = 0; offset < size; offset += LEAF_BYTES, index++) {
    const end = Math.min(size, offset + LEAF_BYTES);
    const length = end - offset;
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    if (bytes.length !== length) throw new Error('blob read length mismatch');
    const prefix = new Uint8Array(16);
    writeU64be(prefix, 0, index);
    writeU64be(prefix, 8, length);
    level.push(await sha256(concatBytes(LEAF_DOMAIN, prefix, bytes)));
  }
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

export function merkleRootOfBytes(bytes) {
  return computeMerkleRoot(new Blob([bytes]));
}

export function rootToB64(root) {
  let binary = '';
  for (const b of root) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Incremental equivalent of computeMerkleRoot used by the receiver. It avoids
// re-reading a large, multi-part Blob for verification after data arrives.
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

  async _leafHash(length) {
    const prefix = new Uint8Array(16);
    writeU64be(prefix, 0, this.leafIndex);
    writeU64be(prefix, 8, length);
    const hash = await sha256(concatBytes(LEAF_DOMAIN, prefix, this.leaf.subarray(0, length)));
    this.leaves.push(hash);
    this.leafIndex += 1;
    this.leafBytes = 0;
  }

  async update(chunk) {
    if (!(chunk instanceof Uint8Array)) throw new Error('chunk must be bytes');
    if (this.total + chunk.length > this.expectedSize) throw new Error('merkle input overflow');
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.leaf) this.leaf = new Uint8Array(LEAF_BYTES);
      const take = Math.min(LEAF_BYTES - this.leafBytes, chunk.length - offset);
      this.leaf.set(chunk.subarray(offset, offset + take), this.leafBytes);
      this.leafBytes += take;
      offset += take;
      this.total += take;
      if (this.leafBytes === LEAF_BYTES) await this._leafHash(LEAF_BYTES);
    }
  }

  async finalize() {
    if (this.total !== this.expectedSize) throw new Error('merkle input incomplete');
    if (this.expectedSize === 0) return sha256(EMPTY_DOMAIN);
    if (this.leafBytes > 0) await this._leafHash(this.leafBytes);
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
