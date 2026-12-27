// Minimal WebSocket transport for the relay protocol. Reconnection policy is
// owned by the host/guest controllers because only they know which mode is active.
import { MAX_RELAY_MESSAGE_BYTES } from '../core/limits.js';

export const RELAY_PROTOCOL_VERSION = 3;
function relayUrl() {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws`;
}

export class RelaySocket {
  constructor({ onOpen, onMessage, onClose }) {
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.ws = null;
    this.intentional = false;
    this.closed = false;
  }

  connect() {
    if (this.ws) return;
    this.intentional = false;
    this.closed = false;
    let ws;
    try {
      ws = new WebSocket(relayUrl());
    } catch {
      this.closed = true;
      queueMicrotask(() => this.onClose?.({ code: 1006, reason: 'construct_failed', intentional: false }));
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.onOpen?.();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws || typeof event.data !== 'string') return;
      if (event.data.length === 0 || event.data.length > MAX_RELAY_MESSAGE_BYTES) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      this.onMessage?.(msg);
    };
    ws.onerror = () => {};
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const intentional = this.intentional;
      this.closed = true;
      this.onClose?.({ code: event.code, reason: typeof event.reason === 'string' ? event.reason : '', intentional });
    };
  }

  send(object) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    let data;
    try { data = JSON.stringify(object); } catch { return false; }
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_RELAY_MESSAGE_BYTES) return false;
    try {
      this.ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  close() {
    const ws = this.ws;
    this.intentional = true;
    this.ws = null;
    if (!ws) return;
    try { ws.close(1000, 'client'); } catch { /* ignore */ }
  }
}
