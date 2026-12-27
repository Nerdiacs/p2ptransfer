// SecureSession owns the application-layer protocol above WebRTC:
//   * transport authentication and per-transport control keys
//   * encrypted manifest exchange and mutual consent
//   * windowed, padded record transfer with resumable epochs
// Signaling is treated as untrusted. File contents are never exposed outside
// authenticated AES-GCM records.
import { b64uDecode, b64uEncode, randomBytes, randomId, readU32be, readU64be, timingSafeEqual } from '../core/encoding.js';
import { deriveControlKey, deriveFileKey, authToken, verifyAuthToken } from '../core/crypto.js';
import {
  encodeControl, decodeControl, encodeDataRecord, decodeDataRecord,
  DATA_RECORD_BYTES, FRAME_VERSION, CHANNEL_DATA, MAX_DATA_CHUNK, RECORD_DATA, RECORD_NOISE, RECORD_END,
} from '../core/frames.js';
import { MerkleAccumulator } from '../core/merkle.js';
import { validateManifest } from '../core/manifest.js';
import { PadPool, PADDING_MODES, decoyCount, maxDecoysForBytes, randomUnit } from '../core/padding.js';
import { ProtocolError } from '../core/errors.js';
import { createMemoryFileSink } from '../staging/memory.js';

const HELLO_PREFIX = 'p2pft1:hello:';
const HELLO_RE = /^p2pft1:hello:([A-Za-z0-9_-]{22})$/;
const OFFER_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const WINDOW_RECORDS = 64;
const ACK_EVERY = 8;
const READ_CHUNK = 8 * 1024 * 1024;
const OFFER_TIMEOUT_MS = 15000;
const DISCONNECT_GRACE_MS = 1500;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5000;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function exactKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

function uint(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function fail(code) {
  throw new ProtocolError(code);
}

function validateResumeState(msg) {
  if (!exactKeys(msg, ['t', 'accepted', 'files']) || typeof msg.accepted !== 'boolean' || !Array.isArray(msg.files)) fail('resume_state');
}

function validateAck(msg) {
  if (!exactKeys(msg, ['t', 'fileId', 'epoch', 'next', 'bytes'])) fail('ack_format');
  if (!uint(msg.fileId) || msg.fileId < 1 || !uint(msg.epoch) || msg.epoch > 0xffffffff || !uint(msg.next) || !uint(msg.bytes)) fail('ack_format');
}

function validateFileDone(msg) {
  if (!exactKeys(msg, ['t', 'fileId', 'epoch']) || !uint(msg.fileId) || msg.fileId < 1 || !uint(msg.epoch) || msg.epoch > 0xffffffff) fail('file_done_format');
}

export class SecureSession {
  /**
   * @param {object} opts
   * @param {'h'|'g'} opts.role
   * @param {object} opts.connection {masterKey, transcriptHash, confirmHostKey, confirmGuestKey}
   * @param {Array} opts.iceServers
   * @param {(data:string)=>boolean} opts.sendSignal
   * @param {(type:string, detail:object)=>void} opts.onEvent
   * @param {Array<{id:number,name:string,size:number,root:string,blob:Blob}>} [opts.files] host only
   * @param {'balanced'|'strong'|'off'} [opts.paddingMode]
   * @param {(fileId:number,size:number)=>Promise<{append(chunk:Uint8Array):Promise<void>,commit():Promise<Blob>,discard():Promise<void>}>} [opts.createFileSink] guest receiver sink factory
   */
  constructor(opts) {
    if (!opts || (opts.role !== 'h' && opts.role !== 'g')) throw new Error('invalid role');
    this.role = opts.role;
    this.masterKey = opts.connection.masterKey;
    this.transcriptHash = opts.connection.transcriptHash;
    this.confirmHostKey = opts.connection.confirmHostKey;
    this.confirmGuestKey = opts.connection.confirmGuestKey;
    this.iceServers = Array.isArray(opts.iceServers) ? opts.iceServers : [];
    this.sendSignalFn = opts.sendSignal;
    this.emitFn = opts.onEvent ?? (() => {});
    this.paddingMode = PADDING_MODES.includes(opts.paddingMode) ? opts.paddingMode : 'balanced';
    this.pad = new PadPool();
    this.createFileSink = typeof opts.createFileSink === 'function'
      ? opts.createFileSink
      : (fileId, size) => Promise.resolve(createMemoryFileSink(size));
    this.pendingData = new Set();

    this.t = null;
    this.ended = false;
    this.completed = false;
    this.signalOnline = false;
    this.peerOnline = false;
    this.retryTimer = null;
    this.retryDelay = RETRY_MIN_MS;
    this.authCount = 0;

    // Host state
    this.manifest = null;
    this.hostFiles = new Map();
    this.manifestAccepted = false;
    this.guestFiles = new Map();
    this.paused = false;
    this.pauseRequested = false;
    this.pendingResume = false;

    // Guest state
    this.manifestState = 'none'; // none | pending | accepted | declined
    this.guestFiles = new Map();

    if (this.role === 'h') {
      const list = Array.isArray(opts.files) ? opts.files : [];
      const meta = list.map((f) => ({ id: f.id, name: f.name, size: f.size, root: f.root }));
      const manifest = validateManifest({ t: 'manifest', files: meta });
      this.manifest = manifest;
      for (const f of list) {
        if (!(f.blob instanceof Blob) || f.blob.size !== f.size) throw new Error('host file mismatch');
        this.hostFiles.set(f.id, f.blob);
      }
    }
  }

  emit(type, detail = {}) {
    try {
      this.emitFn(type, detail);
    } catch {
      // UI failures must not corrupt protocol state.
    }
  }

  // ---------------------------------------------------------------- signaling

  _signal(obj) {
    try {
      return Boolean(this.sendSignalFn(JSON.stringify(obj)));
    } catch {
      return false;
    }
  }

  /** App calls this whenever WebSocket availability or peer presence changes. */
  noteSignal(online, peerOnline) {
    if (this.ended) return;
    const wasOnline = this.signalOnline;
    const wasPeer = this.peerOnline;
    this.signalOnline = Boolean(online);
    if (typeof peerOnline === 'boolean') this.peerOnline = peerOnline;

    if (this.role === 'g') {
      if (this.signalOnline && this.peerOnline && this.authCount > 0 && (!this.t || !this.t.authenticated)) {
        this._signal({ t: 'request_offer' });
      }
      return;
    }
    if (!this.signalOnline || !this.peerOnline) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      // An offer that never authenticated is attached to the old signaling
      // path; discard it and create a fresh one once both peers are online.
      if (this.t && !this.t.authenticated && (!this.signalOnline || (wasPeer && !this.peerOnline) || (!wasOnline && this.signalOnline))) {
        this._teardownTransport(this.t);
        this.emit('transport', { state: 'offline' });
      }
      return;
    }
    if (this.t) {
      if (!this.t.authenticated) {
        this._teardownTransport(this.t);
        this._startHostOffer();
      }
      return;
    }
    this._startHostOffer();
  }

  handleSignal(msg) {
    if (this.ended || !isObject(msg) || typeof msg.t !== 'string') return;
    if (msg.t === 'offer') this._acceptOffer(msg);
    else if (msg.t === 'answer') this._acceptAnswer(msg);
    else if (msg.t === 'ice') this._acceptRemoteCandidate(msg);
    else if (msg.t === 'request_offer' && this.role === 'h' && Object.keys(msg).length === 1) {
      // The guest lost its transport or signaling path. Re-offer even if our
      // side still believes the old channel is alive.
      if (this.t) {
        this._teardownTransport(this.t);
        this.emit('transport', { state: 'offline' });
      }
      if (this.signalOnline && this.peerOnline) {
        this._cancelRetry();
        this._startHostOffer();
      }
    }
  }

  // ------------------------------------------------------------- host offers

  _startHostOffer() {
    if (this.ended || this.role !== 'h' || !this.signalOnline || !this.peerOnline || this.t) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    let t;
    try {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      t = this._newTransport('h', randomId(8), randomBytes(16), pc);
      this.t = t;
      const dc = pc.createDataChannel('p2pft', { ordered: true });
      dc.binaryType = 'arraybuffer';
      this._attachDataChannel(t, dc);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || this.t !== t || t.closed) return;
        this._queueLocalCandidate(t, { t: 'ice', id: t.offerId, r: 'h', c: ev.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => this._onPcState(t);
    } catch {
      if (t) this._teardownTransport(t);
      this._scheduleRetry();
      return;
    }
    (async () => {
      const offer = await t.pc.createOffer();
      if (this.t !== t || t.closed) return;
      await t.pc.setLocalDescription(offer);
      if (this.t !== t || t.closed) return;
      if (!this._signal({ t: 'offer', id: t.offerId, sdp: t.pc.localDescription.sdp })) throw new Error('signal_failed');
      this._flushLocalCandidates(t);
      t.offerTimer = setTimeout(() => {
        t.offerTimer = null;
        if (this.t === t && !t.authenticated) this._transportLost(t, 'offer_timeout');
      }, OFFER_TIMEOUT_MS);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'offer_failed');
    });
  }

  _newTransport(role, offerId, transportId, pc) {
    return {
      role, offerId, transportId, pc, dc: null,
      closed: false, open: false, cryptoReady: false, readyPromise: null,
      ctrlSendKey: null, ctrlRecvKey: null, sendCounter: 0, recvCounter: 0,
      txChain: Promise.resolve(true), rxChain: Promise.resolve(),
      ownAuth: false, peerAuth: false, authenticated: false, authQueued: false,
      candidateBuffer: [], localSignaled: false, pendingRemoteCandidates: [],
      answerApplying: false, remoteSet: false,
      offerTimer: null, disconnectTimer: null,
      runner: null,
    };
  }

  _acceptOffer(msg) {
    if (this.role !== 'g' || this.ended) return;
    if (typeof msg.id !== 'string' || !OFFER_ID_RE.test(msg.id) || typeof msg.sdp !== 'string' || msg.sdp.length < 16 || msg.sdp.length > 64 * 1024) return;
    if (this.t) this._dropCurrentForNewOffer();
    let t;
    try {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      t = this._newTransport('g', msg.id, null, pc);
      this.t = t;
      pc.ondatachannel = (ev) => {
        if (this.t === t && !t.closed) this._attachDataChannel(t, ev.channel);
      };
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || this.t !== t || t.closed) return;
        this._queueLocalCandidate(t, { t: 'ice', id: t.offerId, r: 'g', c: ev.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => this._onPcState(t);
    } catch {
      if (t) this._teardownTransport(t);
      this.emit('transport', { state: 'offline' });
      return;
    }
    (async () => {
      await t.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      t.remoteSet = true;
      await this._flushRemoteCandidates(t);
      const answer = await t.pc.createAnswer();
      if (this.t !== t || t.closed) return;
      await t.pc.setLocalDescription(answer);
      if (this.t !== t || t.closed) return;
      if (!this._signal({ t: 'answer', id: t.offerId, sdp: t.pc.localDescription.sdp })) throw new Error('signal_failed');
      this._flushLocalCandidates(t);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'answer_failed');
    });
  }

  _dropCurrentForNewOffer() {
    const t = this.t;
    if (!t) return;
    this._teardownTransport(t);
    this.emit('transport', { state: 'offline' });
  }

  _acceptAnswer(msg) {
    if (this.role !== 'h' || this.ended) return;
    const t = this.t;
    if (!t || t.closed || msg.id !== t.offerId || t.remoteSet || t.answerApplying) return;
    if (typeof msg.sdp !== 'string' || msg.sdp.length < 16 || msg.sdp.length > 64 * 1024) return;
    t.answerApplying = true;
    (async () => {
      await t.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (this.t !== t || t.closed) return;
      t.remoteSet = true;
      t.answerApplying = false;
      await this._flushRemoteCandidates(t);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'answer_invalid');
    });
  }

  _queueLocalCandidate(t, obj) {
    if (t.localSignaled) {
      if (!this._signal(obj) && !t.authenticated) this._transportLost(t, 'ice_signal_failed');
    } else {
      t.candidateBuffer.push(obj);
    }
  }

  _flushLocalCandidates(t) {
    t.localSignaled = true;
    const queued = t.candidateBuffer.splice(0);
    for (const obj of queued) {
      if (t.closed || this.t !== t) return;
      if (!this._signal(obj) && !t.authenticated) {
        this._transportLost(t, 'ice_signal_failed');
        return;
      }
    }
  }

  _acceptRemoteCandidate(msg) {
    const t = this.t;
    if (!t || t.closed || msg.id !== t.offerId || (msg.r !== 'h' && msg.r !== 'g') || msg.r === this.role) return;
    const c = msg.c;
    if (!isObject(c) || typeof c.candidate !== 'string' || c.candidate.length > 2048) return;
    const init = { candidate: c.candidate };
    if (c.sdpMid !== null && c.sdpMid !== undefined) {
      if (typeof c.sdpMid !== 'string' || c.sdpMid.length > 64) return;
      init.sdpMid = c.sdpMid;
    }
    if (c.sdpMLineIndex !== null && c.sdpMLineIndex !== undefined) {
      if (!Number.isInteger(c.sdpMLineIndex) || c.sdpMLineIndex < 0 || c.sdpMLineIndex > 1024) return;
      init.sdpMLineIndex = c.sdpMLineIndex;
    }
    if (typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 256) init.usernameFragment = c.usernameFragment;
    if (t.remoteSet) void t.pc.addIceCandidate(init).catch(() => {});
    else t.pendingRemoteCandidates.push(init);
  }

  async _flushRemoteCandidates(t) {
    const queued = t.pendingRemoteCandidates.splice(0);
    for (const init of queued) {
      if (t.closed || this.t !== t) return;
      await t.pc.addIceCandidate(init).catch(() => {});
    }
  }

  // --------------------------------------------------------- data channels/hello

  _attachDataChannel(t, dc) {
    t.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (this.t !== t || t.closed) {
        try { dc.close(); } catch { /* ignore */ }
        return;
      }
      t.open = true;
      if (this.role === 'h') {
        t.readyPromise = this._hostChannelReady(t);
        t.readyPromise.catch(() => {
          if (this.t === t && !t.closed) this._transportLost(t, 'hello_failed');
        });
      }
    };
    dc.onmessage = (ev) => {
      if (this.t !== t || t.closed) return;
      t.rxChain = t.rxChain
        .then(async () => {
          if (t.readyPromise) await t.readyPromise;
          if (t.closed || this.t !== t) return;
          await this._onChannelMessage(t, ev.data);
        })
        .catch((err) => {
          if (this.t === t && !t.closed) this._protocolFailure(err);
        });
    };
    dc.onclose = () => {
      if (this.t === t && !t.closed) this._transportLost(t, 'channel_closed');
    };
    dc.onerror = () => {};
  }

  async _hostChannelReady(t) {
    if (t.closed || this.t !== t || !t.dc || t.dc.readyState !== 'open') throw new Error('channel_not_open');
    t.dc.send(HELLO_PREFIX + b64uEncode(t.transportId));
    await this._initTransportCrypto(t, t.transportId);
    if (t.closed || this.t !== t) return;
    await this._sendAuth(t);
  }

  async _initTransportCrypto(t, transportId) {
    t.transportId = transportId;
    const sendDir = this.role === 'h' ? 'h2g' : 'g2h';
    const recvDir = this.role === 'h' ? 'g2h' : 'h2g';
    t.ctrlSendKey = await deriveControlKey(this.masterKey, this.transcriptHash, transportId, sendDir);
    t.ctrlRecvKey = await deriveControlKey(this.masterKey, this.transcriptHash, transportId, recvDir);
    if (t.closed || this.t !== t) return;
    t.sendCounter = 0;
    t.recvCounter = 0;
    t.cryptoReady = true;
  }

  async _sendAuth(t) {
    if (t.authQueued || t.closed || t !== this.t) return;
    t.authQueued = true;
    const key = this.role === 'h' ? this.confirmHostKey : this.confirmGuestKey;
    const token = await authToken(key, this.transcriptHash, t.transportId, this.role);
    if (t.closed || t !== this.t) return;
    const ok = await this._queueControl(t, { t: 'auth', token: b64uEncode(token) });
    if (!ok || t.closed) return;
    t.ownAuth = true;
    this._maybeTransportReady(t);
  }

  _maybeTransportReady(t) {
    if (t.closed || t !== this.t || t.authenticated || !t.ownAuth || !t.peerAuth) return;
    t.authenticated = true;
    this._clearTimer(t, 'offerTimer');
    this._clearTimer(t, 'disconnectTimer');
    this.retryDelay = RETRY_MIN_MS;
    this.authCount += 1;
    this.emit('transport', { state: 'online' });
    if (this.role === 'h') {
      if (this.authCount === 1) {
        this.manifestAccepted = false;
        this.guestFiles = new Map();
        void this._sendManifest(t);
      }
      // Later transports wait for the guest's authenticated resume_state.
    } else if (this.authCount > 1) {
      void this._sendResumeState(t);
    }
  }

  async _sendManifest(t) {
    if (t.closed || t !== this.t) return;
    await this._queueControl(t, this.manifest);
  }

  async _sendResumeState(t) {
    try {
      const state = await this._buildResumeState();
      if (this.ended || !state || t.closed || t !== this.t) return;
      await this._queueControl(t, state);
    } catch (err) {
      if (t === this.t && !t.closed) this._protocolFailure(err);
    }
  }

  async _queueControl(t, object) {
    if (!t || this.t !== t) return Promise.resolve(false);
    const run = t.txChain.then(async () => {
      if (t.closed || this.t !== t || !t.cryptoReady) return false;
      const dc = t.dc;
      if (!dc || dc.readyState !== 'open') throw new Error('channel_not_open');
      const frame = await encodeControl(t.ctrlSendKey, this.transcriptHash, t.sendCounter, object, (n) => this.pad.take(n));
      if (t.closed || this.t !== t || !t.dc || t.dc.readyState !== 'open') throw new Error('channel_closed');
      t.sendCounter += 1;
      t.dc.send(frame);
      return true;
    });
    t.txChain = run.catch(() => {
      if (this.t === t && !t.closed) this._transportLost(t, 'control_send_failed');
      return false;
    });
    return t.txChain;
  }

  // ------------------------------------------------------------- receive path

  async _onChannelMessage(t, data) {
    if (t.closed || this.t !== t || this.ended) return;
    if (typeof data === 'string') {
      await this._onHello(t, data);
      return;
    }
    if (!(data instanceof ArrayBuffer)) fail('frame_type');
    if (!t.cryptoReady) fail('frame_before_hello');
    const frame = new Uint8Array(data);
    if (this.role === 'g' && frame.length === DATA_RECORD_BYTES) {
      const work = this._onDataFrame(t, frame);
      this.pendingData.add(work);
      try {
        await work;
      } finally {
        this.pendingData.delete(work);
      }
      return;
    }
    const object = await decodeControl(t.ctrlRecvKey, this.transcriptHash, frame, t.recvCounter);
    t.recvCounter += 1;
    if (!t.peerAuth) {
      await this._onAuth(t, object);
      return;
    }
    if (object.t === 'auth') fail('auth_repeat');
    if (this.ended) return;
    await this._dispatchControl(t, object);
  }

  async _onHello(t, data) {
    if (this.role !== 'g' || t !== this.t || t.closed || t.transportId || !t.open) fail('hello_state');
    const m = HELLO_RE.exec(data);
    if (!m) fail('hello_format');
    const id = b64uDecode(m[1]);
    if (!id || id.length !== 16) fail('hello_format');
    await this._initTransportCrypto(t, id);
    if (t.closed || this.t !== t) return;
    await this._sendAuth(t);
  }

  async _onAuth(t, object) {
    if (t.recvCounter !== 1 || !exactKeys(object, ['t', 'token']) || typeof object.token !== 'string') fail('auth_format');
    const token = b64uDecode(object.token);
    if (!token || token.length !== 32) fail('auth_format');
    const peerRole = this.role === 'h' ? 'g' : 'h';
    const peerKey = this.role === 'h' ? this.confirmGuestKey : this.confirmHostKey;
    const ok = await verifyAuthToken(peerKey, token, this.transcriptHash, t.transportId, peerRole);
    if (!ok) fail('auth_failed');
    t.peerAuth = true;
    this._maybeTransportReady(t);
  }

  async _dispatchControl(t, object) {
    if (typeof object.t !== 'string') fail('control_type');
    if (this.role === 'h') {
      switch (object.t) {
        case 'resume_state': this._handleResumeState(t, object); return;
        case 'manifest_ok': this._handleManifestOk(t, object); return;
        case 'ack': this._handleAck(t, object); return;
        case 'file_done': this._handleFileDone(t, object); return;
        case 'decline':
          if (!exactKeys(object, ['t'])) fail('decline_format');
          this._terminateFromPeer('peer-declined');
          return;
        case 'bye':
          if (!exactKeys(object, ['t'])) fail('bye_format');
          this._terminateFromPeer('peer-ended');
          return;
        case 'abort':
          if (!exactKeys(object, ['t', 'code']) || typeof object.code !== 'string' || !/^[a-z_]{1,40}$/.test(object.code)) fail('abort_format');
          this._terminateFromPeer('peer-aborted', { code: object.code });
          return;
        default: fail('control_type');
      }
    }
    switch (object.t) {
      case 'manifest': this._handleManifest(t, object); return;
      case 'paused':
        if (!exactKeys(object, ['t'])) fail('paused_format');
        this.emit('paused', {});
        return;
      case 'resume_please':
        if (!exactKeys(object, ['t'])) fail('resume_please_format');
        this.emit('resumed', {});
        this._sendResumeState(t);
        return;
      case 'bye':
        if (!exactKeys(object, ['t'])) fail('bye_format');
        this._terminateFromPeer('peer-ended');
        return;
      case 'abort':
        if (!exactKeys(object, ['t', 'code']) || typeof object.code !== 'string' || !/^[a-z_]{1,40}$/.test(object.code)) fail('abort_format');
        this._terminateFromPeer('peer-aborted', { code: object.code });
        return;
      default: fail('control_type');
    }
  }

  // --------------------------------------------------------------- host state

  _handleManifestOk(t, object) {
    if (!exactKeys(object, ['t'])) fail('manifest_ok_format');
    if (this.manifestAccepted) fail('manifest_ok_state');
    this.manifestAccepted = true;
    this.guestFiles = new Map();
    this.paused = false;
    this.pauseRequested = false;
    this.pendingResume = false;
    for (const f of this.manifest.files) this.guestFiles.set(f.id, { bytes: 0, epoch: 0, verified: false });
    this.emit('manifest-accepted', { resumed: false });
    this._startRunner(t);
  }

  _handleResumeState(t, object) {
    validateResumeState(object);
    if (t.runner) fail('resume_unexpected');
    if (!object.accepted) {
      if (object.files.length !== 0) fail('resume_state');
      this.manifestAccepted = false;
      this.guestFiles = new Map();
      this.pendingResume = false;
      void this._sendManifest(t);
      return;
    }
    if (object.files.length !== this.manifest.files.length) fail('resume_files');
    const files = new Map();
    for (let i = 0; i < object.files.length; i++) {
      const entry = object.files[i];
      const meta = this.manifest.files[i];
      if (!exactKeys(entry, ['id', 'verified', 'bytes', 'epoch']) || entry.id !== meta.id || typeof entry.verified !== 'boolean' || !uint(entry.bytes) || entry.bytes > meta.size || !uint(entry.epoch) || entry.epoch > 0xffffffff) {
        fail('resume_files');
      }
      if (entry.verified && entry.bytes !== meta.size) fail('resume_files');
      files.set(meta.id, { bytes: entry.bytes, epoch: entry.epoch, verified: entry.verified });
    }
    const wasAccepted = this.manifestAccepted;
    this.manifestAccepted = true;
    this.guestFiles = files;
    if (!wasAccepted) this.emit('manifest-accepted', { resumed: true });
    if (this.paused) {
      if (this.pendingResume) {
        this.pendingResume = false;
        this.paused = false;
        this.emit('resumed', {});
      } else {
        // Keep the newly reconnected guest in sync with the host's paused UI.
        void this._queueControl(t, { t: 'paused' });
        return;
      }
    } else {
      this.pendingResume = false;
    }
    this._startRunner(t);
  }

  _handleAck(t, object) {
    validateAck(object);
    const runner = t.runner;
    if (!runner || !runner.file) fail('unexpected_ack');
    if (object.fileId !== runner.file.id || object.epoch !== runner.epoch) fail('ack_epoch');
    if (object.next < runner.acked || object.next > runner.sent) fail('ack_range');
    if (object.bytes < runner.bytes || object.bytes > runner.file.size) fail('ack_bytes');
    runner.acked = object.next;
    runner.bytes = object.bytes;
    this._notifyRunner(runner);
    this._emitHostProgress(runner, runner.file);
  }

  _handleFileDone(t, object) {
    validateFileDone(object);
    const runner = t.runner;
    if (!runner || !runner.file) fail('unexpected_file_done');
    if (object.fileId !== runner.file.id || object.epoch !== runner.epoch || runner.fileDoneResolved) fail('file_done_state');
    runner.fileDoneResolved = true;
    runner.resolveFileDone(true);
    this._notifyRunner(runner);
  }

  _emitHostProgress(runner, file) {
    let totalBytes = 0;
    let totalSize = 0;
    for (const f of this.manifest.files) {
      totalSize += f.size;
      const gs = this.guestFiles?.get(f.id);
      if (gs?.verified) totalBytes += f.size;
      else if (runner && file && f.id === file.id) totalBytes += Math.min(runner.bytes, f.size);
    }
    this.emit('progress', { fileId: file?.id ?? 0, bytes: runner?.bytes ?? 0, size: file?.size ?? 0, totalBytes, totalSize });
  }

  _startRunner(t) {
    if (this.role !== 'h' || t.closed || t !== this.t || t.runner || !t.authenticated || !this.manifestAccepted) return;
    if (this.paused || this.completed) return;
    const runner = {
      t, cancelled: false, waiters: new Set(), file: null, epoch: 0, key: null, sent: 0, acked: 0,
      bytes: 0, fileDoneResolved: false, resolveFileDone: null, fileDonePromise: null,
    };
    t.runner = runner;
    (async () => {
      try {
        for (const file of this.manifest.files) {
          if (runner.cancelled || t.closed || t !== this.t) return;
          const gs = this.guestFiles.get(file.id);
          if (!gs) fail('state');
          if (gs.verified) continue;
          if (this.pauseRequested) {
            await this._performPause(t, runner);
            return;
          }
          await this._runOneFile(t, runner, file, gs);
          if (runner.cancelled || t.closed || t !== this.t) return;
        }
        if (runner.cancelled) return;
        if (t.runner === runner) t.runner = null;
        this.paused = false;
        this.pauseRequested = false;
        this.pendingResume = false;
        if (!this.completed) {
          this._emitHostProgress(null, null);
          this.completed = true;
          this.emit('complete', {});
        }
      } catch (err) {
        if (runner.cancelled || t.closed || t !== this.t) return;
        if (t.runner === runner) t.runner = null;
        this._fatal(err instanceof ProtocolError ? err.code : 'send_failed');
      }
    })();
  }

  async _runOneFile(t, runner, file, gs) {
    const blob = this.hostFiles.get(file.id);
    if (!(blob instanceof Blob) || blob.size !== file.size || gs.bytes > file.size) fail('state');
    const epoch = gs.epoch;
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) fail('epoch');
    const start = gs.bytes;
    const remaining = file.size - start;
    const dataRecords = Math.ceil(remaining / MAX_DATA_CHUNK);
    const decoys = decoyCount(this.paddingMode, remaining, randomUnit());
    const total = dataRecords + decoys + 1; // END is always last
    const allowed = dataRecords + maxDecoysForBytes(remaining) + 3;
    if (total > allowed) fail('padding');
    const preEnd = total - 1;
    const decoySet = new Set();
    while (decoySet.size < decoys) decoySet.add(Math.floor(randomUnit() * preEnd));
    const key = await deriveFileKey(this.masterKey, this.transcriptHash, file.id, epoch);
    if (runner.cancelled || t.closed || t !== this.t) return;

    Object.assign(runner, {
      file, epoch, key, sent: 0, acked: 0, bytes: start, fileDoneResolved: false, resolveFileDone: null,
    });
    runner.fileDonePromise = new Promise((resolve) => { runner.resolveFileDone = resolve; });

    let filePos = start;
    let buffer = null;
    let bufferOffset = 0;
    const readNext = async (n) => {
      const out = new Uint8Array(n);
      let filled = 0;
      while (filled < n) {
        if (!buffer || bufferOffset >= buffer.length) {
          const len = Math.min(READ_CHUNK, file.size - filePos);
          if (len <= 0) throw new Error('unexpected EOF');
          const ab = await blob.slice(filePos, filePos + len).arrayBuffer();
          if (ab.byteLength !== len) throw new Error('short read');
          buffer = new Uint8Array(ab);
          bufferOffset = 0;
        }
        const take = Math.min(n - filled, buffer.length - bufferOffset);
        out.set(buffer.subarray(bufferOffset, bufferOffset + take), filled);
        bufferOffset += take;
        filePos += take;
        filled += take;
      }
      return out;
    };

    let index = 0;
    while (index < total) {
      if (runner.cancelled || t.closed || t !== this.t) return;
      if (this.pauseRequested) {
        while (runner.acked < runner.sent) {
          if (runner.cancelled) return;
          await this._waitRunner(runner);
        }
        if (runner.cancelled) return;
        await this._performPause(t, runner);
        return;
      }
      if (runner.sent - runner.acked >= WINDOW_RECORDS) {
        await this._waitRunner(runner);
        continue;
      }
      let kind;
      let data = new Uint8Array(0);
      if (index === total - 1) {
        kind = RECORD_END;
      } else if (decoySet.has(index)) {
        kind = RECORD_NOISE;
      } else {
        kind = RECORD_DATA;
        const n = Math.min(MAX_DATA_CHUNK, file.size - filePos);
        if (n <= 0) throw new Error('unexpected EOF');
        data = await readNext(n);
      }
      if (runner.cancelled) return;
      const frame = await encodeDataRecord(key, this.transcriptHash, { fileId: file.id, epoch, counter: runner.sent, kind, data }, (n) => this.pad.take(n));
      if (runner.cancelled) return;
      // A pause may have been requested while encrypting. Do not send this
      // frame; the loop will drain and pause (or return after a transport loss).
      if (this.pauseRequested) continue;
      if (t !== this.t || t.closed || !t.dc || t.dc.readyState !== 'open') {
        this._transportLost(t, 'channel_not_open');
        return;
      }
      try {
        t.dc.send(frame);
      } catch {
        this._transportLost(t, 'send_failed');
        return;
      }
      runner.sent += 1;
      index += 1;
    }

    const ok = await runner.fileDonePromise;
    if (!ok || runner.cancelled || t.closed || t !== this.t) return;
    gs.verified = true;
    gs.bytes = file.size;
    runner.file = null;
    runner.key = null;
    this._emitHostProgress(null, null);
    this.emit('file-complete', { fileId: file.id });
  }

  async _performPause(t, runner) {
    if (runner.cancelled) return;
    runner.cancelled = true;
    if (t.runner === runner) t.runner = null;
    this.paused = true;
    this.pauseRequested = false;
    this.pendingResume = false;
    this._notifyRunner(runner);
    this.emit('paused', {});
    await this._queueControl(t, { t: 'paused' });
  }

  _waitRunner(runner) {
    if (runner.cancelled) return Promise.resolve();
    return new Promise((resolve) => runner.waiters.add(resolve));
  }

  _notifyRunner(runner) {
    if (!runner) return;
    const waiters = Array.from(runner.waiters);
    runner.waiters.clear();
    for (const resolve of waiters) resolve();
  }

  // -------------------------------------------------------------- guest state

  _newGuestFileState(file) {
    return {
      bytes: 0, sink: null, verified: false, blob: null, epoch: 0, recordCount: 0,
      epochStartBytes: 0, key: null, keyEpoch: -1, merkle: new MerkleAccumulator(file.size),
    };
  }

  _handleManifest(t, object) {
    if (this.manifestState === 'accepted' || this.manifestState === 'declined') fail('manifest_state');
    let manifest;
    try {
      manifest = validateManifest(object);
    } catch (err) {
      fail(err && typeof err.code === 'string' && /^manifest_/.test(err.code) ? err.code : 'manifest_invalid');
    }
    if (this.manifestState === 'pending') {
      if (JSON.stringify(this.manifest) !== JSON.stringify(manifest)) fail('manifest_changed');
      return;
    }
    this.manifest = manifest;
    this.manifestState = 'pending';
    this.guestFiles = new Map();
    for (const f of manifest.files) this.guestFiles.set(f.id, this._newGuestFileState(f));
    this.emit('manifest', { manifest });
  }

  /** Guest explicitly accepts the manifest. */
  acceptManifest() {
    if (this.role !== 'g' || this.ended || this.manifestState !== 'pending') return false;
    this.manifestState = 'accepted';
    this.guestFiles = new Map();
    for (const f of this.manifest.files) this.guestFiles.set(f.id, this._newGuestFileState(f));
    const t = this.t;
    if (t && t.authenticated) void this._queueControl(t, { t: 'manifest_ok' });
    return true;
  }

  /** Guest declines the manifest and ends the session. */
  async declineManifest() {
    if (this.role !== 'g' || this.ended || this.manifestState !== 'pending') return;
    this.manifestState = 'declined';
    this.ended = true;
    const t = this.t;
    this._cancelRetry();
    if (t && t.authenticated) await this._queueControl(t, { t: 'decline' });
    this._teardownTransport(t);
    this.emit('declined-local', {});
  }

  async _settlePendingData() {
    while (this.pendingData.size) await Promise.allSettled(Array.from(this.pendingData));
  }

  async _buildResumeState() {
    // An old transport may still be writing its last authenticated chunk when
    // the replacement transport authenticates. Resume only after that write
    // settles so the reported offset matches the staged bytes.
    await this._settlePendingData();
    if (this.ended || !this.manifest || this.manifestState !== 'accepted') return { t: 'resume_state', accepted: false, files: [] };
    const files = [];
    for (const f of this.manifest.files) {
      const st = this.guestFiles.get(f.id);
      if (!st) fail('state');
      if (st.verified) {
        files.push({ id: f.id, verified: true, bytes: f.size, epoch: 0 });
      } else {
        if (st.epoch >= 0xffffffff) fail('epoch_exhausted');
        st.epoch += 1;
        st.recordCount = 0;
        st.epochStartBytes = st.bytes;
        st.key = null;
        st.keyEpoch = -1;
        files.push({ id: f.id, verified: false, bytes: st.bytes, epoch: st.epoch });
      }
    }
    return { t: 'resume_state', accepted: true, files };
  }

  _guestProgress(file, st) {
    let totalBytes = 0;
    let totalSize = 0;
    for (const f of this.manifest.files) {
      totalSize += f.size;
      const s = this.guestFiles.get(f.id);
      totalBytes += s.verified ? f.size : (f.id === file.id ? st.bytes : s.bytes);
    }
    this.emit('progress', { fileId: file.id, bytes: st.bytes, size: file.size, totalBytes, totalSize });
  }

  async _onDataFrame(t, frame) {
    if (this.role !== 'g' || this.manifestState !== 'accepted') fail('unexpected_data');
    if (t.closed || this.ended) return;
    if (frame.length !== DATA_RECORD_BYTES || frame[0] !== FRAME_VERSION || frame[1] !== CHANNEL_DATA) fail('data_frame');
    const fileId = readU32be(frame, 2);
    const epoch = readU32be(frame, 6);
    const counter = readU64be(frame, 10);
    if (counter === null) fail('data_header');

    let file = null;
    let st = null;
    for (const f of this.manifest.files) {
      const s = this.guestFiles.get(f.id);
      if (!s) fail('state');
      if (!s.verified) {
        file = f;
        st = s;
        break;
      }
    }
    if (!file) fail('unexpected_data');
    if (fileId !== file.id || epoch !== st.epoch || counter !== st.recordCount) fail('data_header');

    const remainingAtEpochStart = Math.max(0, file.size - st.epochStartBytes);
    const maxRecords = Math.ceil(remainingAtEpochStart / MAX_DATA_CHUNK) + maxDecoysForBytes(remainingAtEpochStart) + 3;
    if (st.recordCount + 1 > maxRecords) fail('data_bound');
    if (!st.key || st.keyEpoch !== epoch) {
      st.key = await deriveFileKey(this.masterKey, this.transcriptHash, fileId, epoch);
      st.keyEpoch = epoch;
    }
    if (t.closed || t !== this.t || this.ended) return;
    const rec = await decodeDataRecord(st.key, this.transcriptHash, frame, { fileId, epoch, counter });
    st.recordCount += 1;

    if (rec.kind === RECORD_DATA) {
      if (st.bytes + rec.data.length > file.size) fail('data_overflow');
      if (!st.sink) {
        try {
          st.sink = await this.createFileSink(file.id, file.size);
          if (!st.sink || typeof st.sink.append !== 'function' || typeof st.sink.commit !== 'function' || typeof st.sink.discard !== 'function') {
            throw new Error('invalid_sink');
          }
        } catch (err) {
          this._storageFailure(err);
          return;
        }
      }
      try {
        await st.sink.append(rec.data);
      } catch (err) {
        this._storageFailure(err);
        return;
      }
      st.bytes += rec.data.length;
      await st.merkle.update(rec.data);
      if (t.closed || t !== this.t || this.ended) return;
    } else if (rec.kind === RECORD_NOISE) {
      // Authenticated padding: intentionally discarded.
    } else if (rec.kind === RECORD_END) {
      if (st.bytes !== file.size) fail('file_incomplete');
      const actual = await st.merkle.finalize();
      const expected = b64uDecode(file.root);
      if (!expected || !timingSafeEqual(actual, expected)) fail('file_integrity');
      if (!st.sink) {
        try {
          st.sink = await this.createFileSink(file.id, file.size);
        } catch (err) {
          this._storageFailure(err);
          return;
        }
      }
      let blob;
      try {
        blob = await st.sink.commit();
      } catch (err) {
        this._storageFailure(err);
        return;
      }
      if (!(blob instanceof Blob) || blob.size !== file.size) {
        this._storageFailure(new Error('invalid_staged_file'));
        return;
      }
      st.sink = null;
      st.merkle = null;
      st.blob = blob;
      st.verified = true;
      st.key = null;
      st.keyEpoch = -1;
      if (t.closed || t !== this.t || this.ended) {
        if (!this.ended) this._announceGuestFile(file, st);
        return;
      }
      await this._queueControl(t, { t: 'ack', fileId: file.id, epoch, next: st.recordCount, bytes: st.bytes });
      await this._queueControl(t, { t: 'file_done', fileId: file.id, epoch });
      if (this.ended) return;
      this._announceGuestFile(file, st);
      return;
    } else {
      fail('data_kind');
    }

    if (st.bytes === file.size && rec.kind !== RECORD_END) {
      // Data is complete, but only END commits the file.
    }
    if (st.recordCount % ACK_EVERY === 0) {
      await this._queueControl(t, { t: 'ack', fileId: file.id, epoch, next: st.recordCount, bytes: st.bytes });
      if (t.closed || t !== this.t || this.ended) return;
      this._guestProgress(file, st);
    }
  }

  _announceGuestFile(file, st) {
    this.emit('file-ready', { fileId: file.id, name: file.name, blob: st.blob });
    this._guestProgress(file, st);
    if (!this.completed && this.manifest.files.every((f) => this.guestFiles.get(f.id)?.verified)) {
      this.completed = true;
      this.emit('complete', {});
    }
  }

  _discardUnverifiedSinks() {
    for (const st of this.guestFiles?.values?.() || []) {
      if (!st || st.verified || !st.sink) continue;
      const sink = st.sink;
      st.sink = null;
      void Promise.resolve(sink.discard()).catch(() => {});
    }
  }

  _storageFailure(err) {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    const t = this.t;
    if (t) this._cancelRunner(t);
    this._discardUnverifiedSinks();
    this._teardownTransport(t);
    const code = err && typeof err.code === 'string' && /^storage_[a-z_]{1,24}$/.test(err.code) ? err.code : 'storage_error';
    this.emit('storage-error', { code });
  }

  // ------------------------------------------------------- control / lifecycle

  /** Host: request a pause at the next record boundary after all sent records are acknowledged. */
  pause() {
    if (this.role !== 'h' || this.ended || this.paused || this.pauseRequested || this.completed) return false;
    const t = this.t;
    if (!t || !t.authenticated || !t.runner) return false;
    this.pauseRequested = true;
    this._notifyRunner(t.runner);
    return true;
  }

  /** Host: resume from paused state. */
  resume() {
    if (this.role !== 'h' || this.ended || !this.paused || this.pendingResume) return false;
    const t = this.t;
    if (!t || !t.authenticated) return false;
    this.pendingResume = true;
    void this._queueControl(t, { t: 'resume_please' });
    return true;
  }

  /** End the session, informing the peer when possible. */
  async end() {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    const t = this.t;
    if (t) this._cancelRunner(t);
    if (t && t.authenticated) await this._queueControl(t, { t: 'bye' });
    this._teardownTransport(t);
    this.emit('ended-local', {});
  }

  /** Close immediately without signaling; used on page unload or UI reset. */
  dispose() {
    if (this.ended) {
      this._discardUnverifiedSinks();
      this._teardownTransport(this.t);
      return;
    }
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    this._teardownTransport(this.t);
  }

  _terminateFromPeer(event, detail = {}) {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    this._teardownTransport(this.t);
    this.emit(event, detail);
  }

  _protocolFailure(err) {
    const code = err instanceof ProtocolError && /^[a-z_]{1,40}$/.test(err.code) ? err.code : 'protocol';
    this._fatal(code);
  }

  _fatal(code) {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    const t = this.t;
    if (t) this._cancelRunner(t);
    const finish = () => {
      this._teardownTransport(t);
      this.emit('fatal', { code });
    };
    if (t && t.authenticated && t === this.t) {
      this._queueControl(t, { t: 'abort', code }).finally(finish);
    } else {
      finish();
    }
  }

  _onPcState(t) {
    if (t !== this.t || t.closed) return;
    const state = t.pc.connectionState;
    if (state === 'failed' || state === 'closed') {
      this._transportLost(t, 'pc_' + state);
    } else if (state === 'disconnected') {
      if (!t.disconnectTimer) {
        t.disconnectTimer = setTimeout(() => {
          t.disconnectTimer = null;
          if (this.t === t && !t.closed && t.pc.connectionState !== 'connected') this._transportLost(t, 'pc_disconnected');
        }, DISCONNECT_GRACE_MS);
      }
    } else if (state === 'connected') {
      this._clearTimer(t, 'disconnectTimer');
    }
  }

  _transportLost(t, reason) {
    if (!t || t !== this.t || t.closed) return;
    this._teardownTransport(t);
    if (this.ended) return;
    this.emit('transport', { state: 'offline', reason });
    this._scheduleRetry();
  }

  _scheduleRetry() {
    if (this.role !== 'h' || this.ended || !this.signalOnline || !this.peerOnline || this.t || this.retryTimer) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.ended && this.signalOnline && this.peerOnline && !this.t) this._startHostOffer();
    }, delay);
  }

  _teardownTransport(t) {
    if (!t || t.closed) return;
    t.closed = true;
    this._clearTimer(t, 'offerTimer');
    this._clearTimer(t, 'disconnectTimer');
    this._cancelRunner(t);
    if (this.t === t) this.t = null;
    try { if (t.dc) t.dc.close(); } catch { /* ignore */ }
    try { t.pc.close(); } catch { /* ignore */ }
  }

  _cancelRunner(t) {
    const runner = t?.runner;
    if (!runner) return;
    runner.cancelled = true;
    if (t.runner === runner) t.runner = null;
    if (runner.resolveFileDone) runner.resolveFileDone(false);
    this._notifyRunner(runner);
  }

  _cancelRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  _clearTimer(t, name) {
    if (t && t[name]) {
      clearTimeout(t[name]);
      t[name] = null;
    }
  }
}
