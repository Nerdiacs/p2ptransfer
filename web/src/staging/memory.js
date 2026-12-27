// In-memory sink used when OPFS is unavailable or a session has no storage
// factory. It preserves the original verified-Blob behavior.

export function createMemoryFileSink(size) {
  const parts = [];
  let bytes = 0;
  let closed = false;
  return {
    async append(chunk) {
      if (closed) throw new Error('sink_closed');
      if (!(chunk instanceof Uint8Array)) throw new Error('sink_chunk');
      if (bytes + chunk.length > size) throw new Error('sink_overflow');
      parts.push(chunk);
      bytes += chunk.length;
    },
    async flush() {
      if (closed) throw new Error('sink_closed');
    },
    async commit() {
      if (closed) throw new Error('sink_closed');
      closed = true;
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      parts.length = 0;
      return blob;
    },
    async discard() {
      closed = true;
      parts.length = 0;
    },
  };
}
