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
import { validateManifest, validateManifestUpdate, validateManifestTransition } from '../core/manifest.js';
import {
  isObject, exactKeys, validateResumeState, validateManifestOk, validateManifestUpdateOk,
  validateStateEntries, validateStateList, validateAck, validateFileDone, validateFileRequest,
} from './validation.js';
import { PadPool, PADDING_MODES, decoyCount, maxDecoysForBytes, randomUnit } from '../core/padding.js';
import { ProtocolError } from '../core/errors.js';
import { createMemoryFileSink } from '../staging/memory.js';
import { emptyPairSummary, selectedConnectionInfo, summarizePairStats } from '../net/connection-path.js';
import { diffSignalingDiagnostics, snapshotSignalingDiagnostics } from '../net/signaling-diagnostics.js';
import {
  CANDIDATE_REJECTION, createCandidateExchange, createCandidateTracker, recordCandidateText,
  recordSdpCandidates, rejectRemoteCandidate, snapshotCandidateExchange, snapshotCandidateSide,
  summarizeCandidate, summarizeSdpCandidates,
} from '../net/ice-candidates.js';
import {
  classifyConnectionFailure, CONNECTION_FAILURE, CONNECTION_TRIGGER, normalizeConnectionTrigger,
} from '../net/connection-diagnostics.js';
import { CONNECTION_LIMITS, sessionRetryDelay } from '../net/retry.js';
import { SIGNAL_CAPABILITY_TYPE, SIGNAL_CAPABILITY_VERSION } from '../net/signal-version.js';
import {
  MAX_TRANSPORTS, MAX_SIGNALS, MAX_NEGOTIATION_SIGNALS, MAX_REQUEST_OFFER_SIGNALS,
  MAX_PENDING_CANDIDATES, MAX_INBOUND_FRAMES, MAX_INBOUND_BYTES,
  MAX_HOST_CONTROL_FRAMES, MAX_HOST_SESSION_CONTROL_FRAMES,
  MAX_GUEST_CONTROL_OVERHEAD_FRAMES, MAX_GUEST_CONTROL_OVERHEAD_BYTES,
  MAX_GUEST_CONTROL_BYTES_PER_CREDIT, MAX_IGNORED_SYNC_CONTROLS,
  MAX_PAUSE_CYCLES, MAX_SDP_BYTES,
  MAX_SIGNAL_DATA_BYTES, SIGNAL_WINDOW_MS,
} from '../core/limits.js';

const HELLO_PREFIX = 'p2ptransfer3:hello:';
const HELLO_RE = /^p2ptransfer3:hello:([A-Za-z0-9_-]{22})$/;
const OFFER_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const WINDOW_RECORDS = 64;
const ACK_EVERY = 8;
// Only one 64-record window is in flight; avoid holding a much larger read
// buffer per concurrent client session.
const READ_CHUNK = 1024 * 1024;
const DISCONNECT_GRACE_MS = 1500;
const PATH_PROBE_DELAY_MS = 200;
const PATH_PROBE_ATTEMPTS = 4;

function fail(code) {
  throw new ProtocolError(code);
}

export class SecureSession {
  /**
   * @param {object} opts
   * @param {'h'|'g'} opts.role
   * @param {object} opts.connection {masterKey, transcriptHash, confirmHostKey, confirmGuestKey}
   * @param {Array} opts.iceServers
   * @param {object} [opts.signalingDiagnostics] local-only safe relay counters shared with the controller
   * @param {(data:string)=>boolean} opts.sendSignal
   * @param {(type:string, detail:object)=>void} opts.onEvent
   * @param {Array<{id:number,name:string,size:number,root:string,blob:Blob}>} [opts.files] host only
   * @param {number} [opts.revision] host only initial manifest revision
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
    this.signalingDiagnostics = opts.signalingDiagnostics || null;
    this.signalAttemptBaseline = snapshotSignalingDiagnostics(this.signalingDiagnostics);
    this.sendSignalFn = opts.sendSignal;
    this.emitFn = opts.onEvent ?? (() => {});
    this.paddingMode = PADDING_MODES.includes(opts.paddingMode) ? opts.paddingMode : 'balanced';
    this.pad = new PadPool();
    this.createFileSink = typeof opts.createFileSink === 'function'
      ? opts.createFileSink
      : (fileId, size) => Promise.resolve(createMemoryFileSink(size));
    this.pendingData = new Set();
    this.seenTransportIds = new Set();
    this.signalWindowStart = 0;
    this.signalCount = 0;
    this.signalCounts = { offer: 0, answer: 0, request_offer: 0, offer_request: 0 };
    this.hostControlTotal = 0;
    this.everAcceptedManifest = false;
    this.everVerifiedFile = false;
    this.hostFileLedger = new Map();
    this.hostRequested = new Set();

    this.t = null;
    this.ended = false;
    this.completed = false;
    this.signalOnline = false;
    this.peerOnline = false;
    this.peerCapabilityVersion = 0;
    this.capabilitySent = false;
    this.capabilityTimer = null;
    this.capabilityRejected = false;
    this.retryTimer = null;
    this.retryAttempts = 0;
    this.authCount = 0;
    this.connectionPathState = 'checking';
    this.attemptSeq = 0;
    this.lastAttemptInitiator = null;
    this.pendingGuestGrant = null;
    this.guestGrantTimer = null;

    // Host state
    this.manifest = null;
    this.hostFiles = new Map();
    this.hostHighestFileId = 0;
    this.manifestAccepted = false;
    this.guestFiles = new Map();
    this.guestRev = 0;
    this.initialOfferedRevs = new Set();
    this.initialPendingSync = false;
    this.pendingUpdate = null;
    this.resumeSent = false;
    this.paused = false;
    this.pauseRequested = false;
    this.pendingResume = false;

    // Guest state
    this.manifestState = 'none'; // none | pending | accepted | declined
    this.guestFiles = new Map();
    this.highestFileId = 0;
    this.removedFiles = new Map();
    this.guestPaused = false;
    this.guestPauseCycles = 0;

    if (this.role === 'h') {
      const list = Array.isArray(opts.files) ? opts.files : [];
      const meta = list.map((f) => ({ id: f.id, name: f.name, size: f.size, root: f.root }));
      const manifest = validateManifest({ t: 'manifest', rev: opts.revision ?? 1, files: meta });
      this.manifest = manifest;
      this.hostHighestFileId = manifest.files.reduce((m, f) => Math.max(m, f.id), 0);
      for (const f of list) {
        if (!(f.blob instanceof Blob) || f.blob.size !== f.size) throw new Error('host file mismatch');
        this.hostFiles.set(f.id, f.blob);
      }
    }
  }

  /** Host: publish a newer shared file snapshot to this client session. */
  updateFiles(manifest, files) {
    if (this.role !== 'h' || this.ended) return false;
    const canonical = validateManifest(manifest);
    const list = Array.isArray(files) ? files : [];
    if (list.length !== canonical.files.length) throw new Error('host file mismatch');
    const byId = new Map(canonical.files.map((f) => [f.id, f]));
    const blobs = new Map();
    for (const f of list) {
      const meta = byId.get(f.id);
      if (!meta || f.name !== meta.name || f.size !== meta.size || f.root !== meta.root) throw new Error('host manifest mismatch');
      if (!(f.blob instanceof Blob) || f.blob.size !== f.size) throw new Error('host file mismatch');
      blobs.set(f.id, f.blob);
    }
    if (this.manifest && canonical.rev <= this.manifest.rev) {
      if (canonical.rev === this.manifest.rev && JSON.stringify(canonical) === JSON.stringify(this.manifest)) return false;
      throw new Error('manifest revision regression');
    }
    if (this.manifest) validateManifestTransition(this.manifest, canonical, this.hostHighestFileId);
    this.manifest = canonical;
    this.hostHighestFileId = Math.max(this.hostHighestFileId, canonical.files.reduce((m, f) => Math.max(m, f.id), 0));
    this.hostFiles = blobs;
    for (const id of this.hostRequested) {
      if (!canonical.files.some((f) => f.id === id)) this.hostRequested.delete(id);
    }
    this._onTargetChanged();
    return true;
  }

  _isSyncing() {
    return Boolean(this.pendingUpdate) || (this.manifestAccepted && this.guestRev !== this.manifest?.rev);
  }

  _onTargetChanged() {
    if (this.ended || this.role !== 'h') return;
    const t = this.t;
    if (!t || t.closed || !t.authenticated) return;
    if (!this.manifestAccepted || this.initialPendingSync) {
      if (!this.initialOfferedRevs.has(this.manifest.rev)) void this._sendManifest(t);
      return;
    }
    if (t.runner) this._cancelRunner(t);
    this._pumpManifestSync(t);
  }

  _pumpManifestSync(t) {
    if (this.ended || this.role !== 'h' || !t || t !== this.t || t.closed || !t.authenticated || !this.manifestAccepted) return;
    if (this.pendingUpdate) return;
    if (this.guestRev === this.manifest.rev) {
      this._afterSynced(t);
      return;
    }
    if (this.guestRev > this.manifest.rev) {
      this._fatal('manifest_state');
      return;
    }
    if (t.runner) this._cancelRunner(t);
    const target = this.manifest;
    // Stale controls belong to this update crossing the channel. Keeping one
    // bounded allowance per resync prevents ordinary edits accumulating into
    // a false control-flood failure over a long-lived transport.
    t.ignoredSyncControls = 0;
    this.pendingUpdate = target;
    void this._queueControl(t, { t: 'manifest_update', rev: target.rev, files: target.files });
  }

  _afterSynced(t) {
    if (this.ended || t !== this.t || t.closed || !this.manifestAccepted || !t.authenticated) return;
    if (this.paused) {
      if (this.pendingResume) {
        if (!this.resumeSent) {
          this.resumeSent = true;
          void this._queueControl(t, { t: 'resume_please' });
        }
      } else {
        void this._queueControl(t, { t: 'paused' });
      }
      return;
    }
    if (this._completeSyncedIfDone()) return;
    this._emitHostProgress(null, null);
    this._startRunner(t);
  }

  _completeSyncedIfDone() {
    if (!this.manifestAccepted || this.guestRev !== this.manifest.rev) return false;
    if (!this._allFilesVerified()) {
      this.completed = false;
      return false;
    }
    this.paused = false;
    this.pauseRequested = false;
    this.pendingResume = false;
    this.resumeSent = false;
    this._emitHostProgress(null, null);
    return this._maybeMarkComplete();
  }

  _allFilesVerified() {
    return this.manifest.files.every((f) => this.guestFiles.get(f.id)?.verified === true);
  }

  _markComplete(ready) {
    if (!ready) {
      this.completed = false;
      return false;
    }
    if (!this.completed) {
      this.completed = true;
      this.emit('complete', {});
    }
    return true;
  }

  _noteVerifiedStates(states) {
    for (const state of states?.values?.() || []) {
      if (state?.verified === true) {
        this.everVerifiedFile = true;
        return;
      }
    }
  }

  _maybeMarkComplete() {
    const synced = this.manifestAccepted && this.guestRev === this.manifest.rev;
    return this._markComplete(synced && this.everVerifiedFile && this._allFilesVerified());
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
      const data = JSON.stringify(obj);
      if (typeof data !== 'string' || data.length === 0 || data.length > MAX_SIGNAL_DATA_BYTES) return false;
      return Boolean(this.sendSignalFn(data));
    } catch {
      return false;
    }
  }

  /** App calls this whenever WebSocket availability or peer presence changes. */
  noteSignal(online, peerOnline) {
    if (this.ended || this.capabilityRejected) return;
    const wasOnline = this.signalOnline;
    const wasPeer = this.peerOnline;
    this.signalOnline = Boolean(online);
    if (typeof peerOnline === 'boolean') this.peerOnline = peerOnline;

    if (!this.signalOnline || !this.peerOnline) {
      this.capabilitySent = false;
      this._clearCapabilityTimer();
    }

    if (this.role === 'g') {
      if (this.signalOnline && this.peerOnline) {
        this._advertiseCapability();
        if (this._peerCapable() && this.authCount > 0 && (!this.t || !this.t.authenticated)) {
          this._signal({ t: 'request_offer' });
        }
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
    this._advertiseCapability();
    if (!this._peerCapable()) return;
    if (this.t) {
      if (!this.t.authenticated) {
        this._teardownTransport(this.t);
        this._startHostOffer();
      }
      return;
    }
    this._startHostOffer();
  }

  _peerCapable() {
    return this.peerCapabilityVersion === SIGNAL_CAPABILITY_VERSION;
  }

  _advertiseCapability() {
    if (this.ended || this.capabilityRejected || !this.signalOnline || !this.peerOnline) return;
    if (!this.capabilitySent) this.capabilitySent = this._signal({ t: SIGNAL_CAPABILITY_TYPE, v: SIGNAL_CAPABILITY_VERSION });
    if (!this.capabilitySent || this._peerCapable() || this.capabilityTimer) return;
    this.capabilityTimer = setTimeout(() => {
      this.capabilityTimer = null;
      if (!this.ended && !this._peerCapable() && this.signalOnline && this.peerOnline) this._markIncompatiblePeer();
    }, CONNECTION_LIMITS.capabilityTimeoutMs);
  }

  _clearCapabilityTimer() {
    if (this.capabilityTimer) {
      clearTimeout(this.capabilityTimer);
      this.capabilityTimer = null;
    }
  }

  _markIncompatiblePeer() {
    if (this.ended || this.capabilityRejected) return;
    this.capabilityRejected = true;
    this._clearCapabilityTimer();
    this._cancelRetry();
    const t = this.t;
    if (t && !t.authenticated) {
      this._teardownTransport(t);
      this.emit('transport', { state: 'offline', reason: 'capability' });
    }
    this._setConnectionPath('checking');
    const detail = {
      attempt: Math.max(1, this.attemptSeq),
      reason: CONNECTION_FAILURE.INCOMPATIBLE,
      trigger: CONNECTION_TRIGGER.CAPABILITY_MISMATCH,
    };
    const signaling = this._signalingDelta();
    if (signaling) detail.signaling = signaling;
    this.emit('connection-failure', detail);
  }

  _handleCapability(msg) {
    if (Object.keys(msg).length !== 2 || msg.v !== SIGNAL_CAPABILITY_VERSION) return;
    if (this._peerCapable()) return;
    this.peerCapabilityVersion = SIGNAL_CAPABILITY_VERSION;
    this._clearCapabilityTimer();
    if (!this.signalOnline || !this.peerOnline) return;
    if (this.role === 'g') {
      if (this.authCount > 0 && (!this.t || !this.t.authenticated)) this._signal({ t: 'request_offer' });
      return;
    }
    if (!this.t && !this.retryTimer && !this.pendingGuestGrant) this._startHostOffer();
  }

  handleSignal(msg) {
    if (this.ended || this.capabilityRejected || !isObject(msg) || typeof msg.t !== 'string') return;
    const now = Date.now();
    if (!this.signalWindowStart || now - this.signalWindowStart >= SIGNAL_WINDOW_MS) {
      this.signalWindowStart = now;
      this.signalCount = 0;
      this.signalCounts = { offer: 0, answer: 0, request_offer: 0, offer_request: 0 };
    }
    if (this.signalCount >= MAX_SIGNALS) return;
    this.signalCount += 1;
    if (msg.t === SIGNAL_CAPABILITY_TYPE) {
      this._handleCapability(msg);
    } else if (msg.t === 'offer') {
      this.signalCounts.offer += 1;
      if (this.signalCounts.offer > MAX_NEGOTIATION_SIGNALS) return;
      this._acceptOffer(msg);
    } else if (msg.t === 'answer') {
      this.signalCounts.answer += 1;
      if (this.signalCounts.answer > MAX_NEGOTIATION_SIGNALS) return;
      this._acceptAnswer(msg);
    } else if (msg.t === 'ice') this._acceptRemoteCandidate(msg);
    else if (msg.t === 'request_offer' && this.role === 'h' && Object.keys(msg).length === 1) {
      this.signalCounts.request_offer += 1;
      if (this.signalCounts.request_offer > MAX_REQUEST_OFFER_SIGNALS) return;
      // Signaling is untrusted. A relay can forge request_offer, so never tear
      // down a healthy authenticated direct transport or an in-progress
      // unauthenticated attempt for it; retries only start from an idle state.
      if (this.t) {
        if (!this.t.authenticated) return;
        if (this._transportHealthy(this.t)) return;
        this._teardownTransport(this.t);
        this.emit('transport', { state: 'offline' });
      }
      if (this._peerCapable() && this.signalOnline && this.peerOnline) {
        this._cancelRetry();
        this._startHostOffer();
      }
    } else if (msg.t === 'offer_request' && this.role === 'g') {
      this.signalCounts.offer_request += 1;
      if (this.signalCounts.offer_request > MAX_REQUEST_OFFER_SIGNALS) return;
      if (Object.keys(msg).length !== 2 || typeof msg.grant !== 'string' || !OFFER_ID_RE.test(msg.grant)) return;
      // A relay can forge this grant. It may start only a fresh, unauthenticated
      // guest offer and must never disturb a healthy direct transport.
      if (!this._peerCapable() || !this.signalOnline || this.ended || this.capabilityRejected) return;
      if (this.t) {
        if (this.t.authenticated) return;
        this._teardownTransport(this.t);
        this.emit('transport', { state: 'offline' });
      }
      this._startOffer('g', msg.grant);
    }
  }

  _transportHealthy(t) {
    return Boolean(t && !t.closed && t.authenticated && t.dc && t.dc.readyState === 'open'
      && t.pc && t.pc.connectionState !== 'failed' && t.pc.connectionState !== 'closed');
  }

  // ---------------------------------------------------------- transport offers

  _startHostOffer() {
    if (this.ended || this.capabilityRejected || !this._peerCapable() || this.role !== 'h' || !this.signalOnline || !this.peerOnline || this.t) return;
    this._clearGuestGrant();
    this._startOffer('h');
  }

  /**
   * Start a fresh direct attempt. Host attempts create the initial offer.
   * Guest attempts run only after a host grant and keep the host authoritative.
   */
  _startOffer(initiator, grant = null) {
    if (this.ended || this.capabilityRejected || !this._peerCapable() || this.role !== initiator || this.t) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    let transportId = null;
    if (initiator === 'h') {
      if (this.seenTransportIds.size >= MAX_TRANSPORTS) {
        this._fatal('transport_limit');
        return;
      }
      let transportKey;
      do {
        transportId = randomBytes(16);
        transportKey = b64uEncode(transportId);
      } while (this.seenTransportIds.has(transportKey));
      this.seenTransportIds.add(transportKey);
    }
    let t;
    try {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      t = this._newTransport(this.role, randomId(8), transportId, pc, initiator);
      this.t = t;
      this.lastAttemptInitiator = initiator;
      this._setConnectionPath('checking');
      this._emitConnectionProgress(t, 'signaling');
      const dc = pc.createDataChannel('p2ptransfer', { ordered: true });
      dc.binaryType = 'arraybuffer';
      this._attachDataChannel(t, dc);
      pc.onicecandidate = (ev) => {
        if (this.t !== t || t.closed) return;
        if (!ev.candidate) {
          t.gatherEnded = true;
          this._finishGatherWait(t);
          return;
        }
        this._noteLocalCandidate(t, ev.candidate.candidate);
        this._queueLocalCandidate(t, { t: 'ice', id: t.offerId, r: this.role, c: ev.candidate.toJSON() });
      };
      pc.onicegatheringstatechange = () => {
        if (this.t === t && !t.closed && pc.iceGatheringState === 'complete') {
          t.gatherEnded = true;
          this._finishGatherWait(t);
        }
      };
      pc.onconnectionstatechange = () => this._onPcState(t);
    } catch {
      if (t) this._teardownTransport(t);
      if (this.role === 'h') this._scheduleRetry();
      else this.emit('transport', { state: 'offline' });
      return;
    }
    (async () => {
      const offer = await t.pc.createOffer();
      if (this.t !== t || t.closed) return;
      await t.pc.setLocalDescription(offer);
      if (this.t !== t || t.closed) return;
      await this._waitForIceGathering(t);
      if (this.t !== t || t.closed) return;
      const sdp = this._buildSignaledSdp(t, t.pc.localDescription.sdp);
      this._noteLocalSdp(t, sdp);
      const signal = { t: 'offer', id: t.offerId, sdp, cap: SIGNAL_CAPABILITY_VERSION };
      if (grant) signal.grant = grant;
      if (!this._signal(signal)) throw new Error('signal_failed');
      this._flushLocalCandidates(t);
      this._startOfferTimer(t);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'offer_failed');
    });
  }

  _newTransport(role, offerId, transportId, pc, offerer = role) {
    return {
      role, offerer, offerId, transportId, pc, dc: null,
      closed: false, open: false, cryptoReady: false, readyPromise: null,
      ctrlSendKey: null, ctrlRecvKey: null, sendCounter: 0, recvCounter: 0,
      txChain: Promise.resolve(true), rxChain: Promise.resolve(),
      ownAuth: false, peerAuth: false, authenticated: false, authQueued: false,
      candidateBuffer: [], localSignaled: false, pendingRemoteCandidates: [],
      answerApplying: false, remoteSet: false,
      offerTimer: null, connectTimer: null, monitorTimer: null,
      disconnectTimer: null, pathTimer: null, authTimer: null,
      gatherTimer: null, gatherResolve: null, gatherEnded: false,
      attempt: ++this.attemptSeq, iceSummary: null, lastProgressSignature: null,
      localCandidates: createCandidateTracker(), remoteCandidates: createCandidateTracker(),
      localCandidateLines: [], exchange: createCandidateExchange(), pairStats: emptyPairSummary(),
      pathResolved: false, pathFamily: 'unknown', connectedReported: false,
      inboundFrames: 0, inboundBytes: 0, hostControlCount: 0,
      hostSentControls: 0, hostSentControlBytes: 0,
      guestControlCount: 0, guestControlBytes: 0,
      ignoredSyncControls: 0, sentRecords: 0, fileAttempts: 0,
      runner: null,
    };
  }

  _acceptOffer(msg) {
    if (this.ended || !isObject(msg)) return;
    if (typeof msg.id !== 'string' || !OFFER_ID_RE.test(msg.id) || typeof msg.sdp !== 'string' || msg.sdp.length < 16 || msg.sdp.length > MAX_SDP_BYTES) return;
    if (msg.cap !== SIGNAL_CAPABILITY_VERSION) return;
    if (this.role === 'g') {
      if (Object.keys(msg).length !== 4) return;
      this._acceptRemoteOffer(msg, 'h');
      return;
    }
    // A host accepts a guest-created offer only once, against the grant it
    // issued. Unsolicited or replayed offers cannot replace a transport.
    if (typeof this.pendingGuestGrant !== 'string' || msg.grant !== this.pendingGuestGrant) return;
    if (Object.keys(msg).length !== 5) return;
    this._emitConnectionTrace('grant-accepted', { attempt: this.attemptSeq + 1, initiator: 'g' });
    this._clearGuestGrant();
    this._acceptRemoteOffer(msg, 'g');
  }

  _acceptRemoteOffer(msg, offerer) {
    if (this.role === offerer) return;
    // A malicious relay must not replace an authenticated direct transfer.
    if (this.t && this.t.authenticated && this._transportHealthy(this.t)) return;
    if (this.t) this._dropCurrentForNewOffer();
    let t;
    try {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const transportId = this.role === 'h' ? randomBytes(16) : null;
      t = this._newTransport(this.role, msg.id, transportId, pc, offerer);
      this.t = t;
      this.lastAttemptInitiator = offerer;
      this._setConnectionPath('checking');
      this._emitConnectionProgress(t, 'signaling');
      pc.ondatachannel = (ev) => {
        if (this.t === t && !t.closed) this._attachDataChannel(t, ev.channel);
      };
      pc.onicecandidate = (ev) => {
        if (this.t !== t || t.closed) return;
        if (!ev.candidate) {
          t.gatherEnded = true;
          this._finishGatherWait(t);
          return;
        }
        this._noteLocalCandidate(t, ev.candidate.candidate);
        this._queueLocalCandidate(t, { t: 'ice', id: t.offerId, r: this.role, c: ev.candidate.toJSON() });
      };
      pc.onicegatheringstatechange = () => {
        if (this.t === t && !t.closed && pc.iceGatheringState === 'complete') {
          t.gatherEnded = true;
          this._finishGatherWait(t);
        }
      };
      pc.onconnectionstatechange = () => this._onPcState(t);
    } catch {
      if (t) this._teardownTransport(t);
      this.emit('transport', { state: 'offline' });
      if (this.role === 'h') this._scheduleRetry();
      return;
    }
    (async () => {
      await t.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      if (this.t !== t || t.closed) return;
      this._noteRemoteSdp(t, msg.sdp);
      t.answerApplying = true;
      this._markRemoteReady(t);
      await this._flushRemoteCandidates(t);
      const answer = await t.pc.createAnswer();
      if (this.t !== t || t.closed) return;
      await t.pc.setLocalDescription(answer);
      if (this.t !== t || t.closed) return;
      await this._waitForIceGathering(t);
      if (this.t !== t || t.closed) return;
      const sdp = this._buildSignaledSdp(t, t.pc.localDescription.sdp);
      this._noteLocalSdp(t, sdp);
      if (!this._signal({ t: 'answer', id: t.offerId, sdp, cap: SIGNAL_CAPABILITY_VERSION })) throw new Error('signal_failed');
      t.answerApplying = false;
      this._flushLocalCandidates(t);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'answer_failed');
    });
  }

  _dropCurrentForNewOffer() {
    const t = this.t;
    if (!t) return;
    this._teardownTransport(t);
    this._setConnectionPath('checking');
    this.emit('transport', { state: 'offline' });
  }

  _acceptAnswer(msg) {
    if (this.ended || !isObject(msg)) return;
    if (msg.cap !== SIGNAL_CAPABILITY_VERSION) return;
    const t = this.t;
    if (!t || t.closed || t.authenticated || t.offerer !== this.role) return;
    if (msg.id !== t.offerId || t.remoteSet || t.answerApplying) return;
    if (Object.keys(msg).length !== 4 || typeof msg.sdp !== 'string' || msg.sdp.length < 16 || msg.sdp.length > MAX_SDP_BYTES) return;
    t.answerApplying = true;
    (async () => {
      await t.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (this.t !== t || t.closed) return;
      this._noteRemoteSdp(t, msg.sdp);
      t.answerApplying = false;
      this._markRemoteReady(t);
      await this._flushRemoteCandidates(t);
    })().catch(() => {
      if (this.t === t) this._transportLost(t, 'answer_invalid');
    });
  }

  _updateConnectionSummary(t) {
    if (!t?.localCandidates || !t?.remoteCandidates) return;
    t.iceSummary = {
      local: snapshotCandidateSide(t.localCandidates.summary),
      remote: snapshotCandidateSide(t.remoteCandidates.summary),
      pairs: t.pairStats || emptyPairSummary(),
      exchange: t.exchange ? snapshotCandidateExchange(t.exchange) : null,
    };
  }

  _noteLocalCandidate(t, candidate) {
    if (!t?.localCandidates) return;
    if (recordCandidateText(t.localCandidates, candidate)) {
      if (t.exchange) t.exchange.local.generated += 1;
      if (t.localCandidateLines.length < MAX_PENDING_CANDIDATES) t.localCandidateLines.push(candidate.trim());
      this._updateConnectionSummary(t);
    }
  }

  _noteLocalSdp(t, sdp) {
    if (!t?.localCandidates) return;
    const added = recordSdpCandidates(t.localCandidates, sdp);
    if (added > 0) {
      if (t.exchange) t.exchange.local.generated += added;
      this._updateConnectionSummary(t);
    }
  }

  _noteRemoteCandidate(t, candidate) {
    if (!t?.remoteCandidates) return;
    if (recordCandidateText(t.remoteCandidates, candidate)) this._updateConnectionSummary(t);
  }

  _noteRemoteSdp(t, sdp) {
    if (!t?.remoteCandidates) return;
    const count = summarizeSdpCandidates(sdp).length;
    if (t.exchange && count > 0) t.exchange.remote.sdpCandidates += count;
    const added = recordSdpCandidates(t.remoteCandidates, sdp);
    if (added > 0 || count > 0) this._updateConnectionSummary(t);
  }

  _queueLocalCandidate(t, obj) {
    const exchange = t.exchange?.local;
    if (exchange) exchange.signalsQueued += 1;
    if (t.localSignaled) {
      if (this._signal(obj)) {
        if (exchange) exchange.signalsSent += 1;
        this._updateConnectionSummary(t);
      } else {
        if (exchange) exchange.signalsFailed += 1;
        this._updateConnectionSummary(t);
        if (!t.authenticated) this._transportLost(t, 'ice_signal_failed');
      }
    } else if (t.candidateBuffer.length < MAX_PENDING_CANDIDATES) {
      t.candidateBuffer.push(obj);
      this._updateConnectionSummary(t);
    } else {
      if (exchange) exchange.signalsFailed += 1;
      this._updateConnectionSummary(t);
    }
  }

  _flushLocalCandidates(t) {
    t.localSignaled = true;
    const queued = t.candidateBuffer.splice(0);
    const exchange = t.exchange?.local;
    for (const obj of queued) {
      if (t.closed || this.t !== t) return;
      if (!this._signal(obj)) {
        if (exchange) exchange.signalsFailed += 1;
        this._updateConnectionSummary(t);
        if (!t.authenticated) this._transportLost(t, 'ice_signal_failed');
        return;
      }
      if (exchange) exchange.signalsSent += 1;
      this._updateConnectionSummary(t);
    }
  }

  _rejectRemoteCandidate(t, reason) {
    if (!t?.exchange?.remote) return;
    rejectRemoteCandidate(t.exchange, reason);
    this._updateConnectionSummary(t);
  }

  _acceptRemoteCandidate(msg) {
    const t = this.t;
    if (!t || t.closed) return;
    const exchange = t.exchange?.remote;
    if (exchange) exchange.signalsReceived += 1;
    if (msg.id !== t.offerId) {
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.STALE_OFFER);
      return;
    }
    if ((msg.r !== 'h' && msg.r !== 'g') || msg.r === this.role) {
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.WRONG_ROLE);
      return;
    }
    if (t.authenticated) {
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.AUTHENTICATED);
      return;
    }
    const c = msg.c;
    if (!isObject(c) || typeof c.candidate !== 'string' || c.candidate.length > 2048) {
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.MALFORMED);
      return;
    }
    const init = { candidate: c.candidate };
    if (c.sdpMid !== null && c.sdpMid !== undefined) {
      if (typeof c.sdpMid !== 'string' || c.sdpMid.length > 64) {
        this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.MALFORMED);
        return;
      }
      init.sdpMid = c.sdpMid;
    }
    if (c.sdpMLineIndex !== null && c.sdpMLineIndex !== undefined) {
      if (!Number.isInteger(c.sdpMLineIndex) || c.sdpMLineIndex < 0 || c.sdpMLineIndex > 1024) {
        this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.MALFORMED);
        return;
      }
      init.sdpMLineIndex = c.sdpMLineIndex;
    }
    if (typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 256) init.usernameFragment = c.usernameFragment;
    if (exchange) exchange.signalsAccepted += 1;
    this._noteRemoteCandidate(t, c.candidate);
    if (t.remoteSet) {
      void this._applyRemoteCandidate(t, init);
    } else if (t.pendingRemoteCandidates.length < MAX_PENDING_CANDIDATES) {
      t.pendingRemoteCandidates.push({ init, candidate: c.candidate });
      if (exchange) exchange.signalsQueued += 1;
      this._updateConnectionSummary(t);
    } else {
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.BUFFER_FULL);
    }
  }

  _applyRemoteCandidate(t, init) {
    return t.pc.addIceCandidate(init).then(() => {
      if (this.t !== t || t.closed) return;
      const exchange = t.exchange?.remote;
      if (exchange) exchange.signalsApplied += 1;
      this._updateConnectionSummary(t);
    }).catch(() => {
      if (this.t !== t || t.closed) return;
      const exchange = t.exchange?.remote;
      this._rejectRemoteCandidate(t, CANDIDATE_REJECTION.ADD_FAILED);
      if (exchange && !exchange.addFailureReported) {
        exchange.addFailureReported = true;
        this._emitConnectionTrace('remote-candidate-add-failed', { attempt: t.attempt });
      }
    });
  }

  async _flushRemoteCandidates(t) {
    const queued = t.pendingRemoteCandidates.splice(0);
    for (const item of queued) {
      if (t.closed || this.t !== t) return;
      if (t.exchange?.remote) {
        t.exchange.remote.signalsFlushed += 1;
        this._updateConnectionSummary(t);
      }
      await this._applyRemoteCandidate(t, item.init);
    }
  }

  // --------------------------------------------------------- attempt lifecycle

  _markRemoteReady(t) {
    if (!t || t.closed || t.remoteSet) return;
    t.remoteSet = true;
    this._clearTimer(t, 'offerTimer');
    if (t.authenticated) return;
    this._startConnectTimer(t);
    this._updateConnectionSummary(t);
    this._emitConnectionProgress(t, t.iceSummary?.pairs?.total > 0 ? 'checking' : 'discovering');
    this._startConnectionMonitor(t);
  }

  _buildSignaledSdp(t, sdp) {
    if (typeof sdp !== 'string' || sdp.length === 0) throw new Error('sdp_missing');
    let result = sdp;
    const keys = new Set(summarizeSdpCandidates(sdp).map((info) => info.key));
    let extra = '';
    for (const raw of t.localCandidateLines || []) {
      const line = raw.startsWith('a=') ? raw.slice(2) : raw;
      const info = summarizeCandidate(line);
      if (!info || keys.has(info.key)) continue;
      keys.add(info.key);
      extra += `a=${line}\r\n`;
    }
    if (!extra) return result;
    const endIndex = result.indexOf('a=end-of-candidates');
    if (endIndex >= 0) {
      result = result.slice(0, endIndex) + extra + result.slice(endIndex);
    } else {
      if (!result.endsWith('\n')) result += '\r\n';
      result += extra;
    }
    if (result.length > MAX_SDP_BYTES) throw new Error('sdp_too_large');
    return result;
  }

  _waitForIceGathering(t) {
    if (!t || t.closed || this.t !== t || t.gatherEnded || t.pc?.iceGatheringState === 'complete'
      || typeof t.pc?.iceGatheringState !== 'string') {
      return Promise.resolve();
    }
    if (t.gatherResolve) return Promise.resolve();
    return new Promise((resolve) => {
      t.gatherResolve = resolve;
      this._clearTimer(t, 'gatherTimer');
      t.gatherTimer = setTimeout(() => this._finishGatherWait(t), CONNECTION_LIMITS.gatherTimeoutMs);
    });
  }

  _finishGatherWait(t) {
    if (!t) return;
    this._clearTimer(t, 'gatherTimer');
    const resolve = t.gatherResolve;
    t.gatherResolve = null;
    if (resolve) resolve();
  }

  _startOfferTimer(t) {
    this._clearTimer(t, 'offerTimer');
    t.offerTimer = setTimeout(() => {
      t.offerTimer = null;
      if (this.t === t && !t.authenticated && !t.remoteSet) this._transportLost(t, 'offer_timeout');
    }, CONNECTION_LIMITS.signalingTimeoutMs);
  }

  _startConnectTimer(t) {
    if (t.connectTimer || t.authenticated || t.closed) return;
    t.connectTimer = setTimeout(() => {
      t.connectTimer = null;
      if (this.t === t && !t.authenticated && !t.closed) this._transportLost(t, 'connect_timeout');
    }, CONNECTION_LIMITS.connectTimeoutMs);
  }

  _startAuthTimer(t) {
    this._clearTimer(t, 'connectTimer');
    this._clearTimer(t, 'monitorTimer');
    if (t.authTimer || t.authenticated || t.closed) return;
    t.authTimer = setTimeout(() => {
      t.authTimer = null;
      if (this.t === t && !t.authenticated && !t.closed) this._transportLost(t, 'auth_timeout');
    }, CONNECTION_LIMITS.authTimeoutMs);
  }

  _startConnectionMonitor(t) {
    if (typeof t?.pc?.getStats !== 'function' || t.monitorTimer || t.authenticated) return;
    const poll = async () => {
      t.monitorTimer = null;
      if (t.closed || this.t !== t || this.ended || t.authenticated) return;
      let pairs = null;
      try {
        pairs = summarizePairStats(await t.pc.getStats());
      } catch {
        pairs = null;
      }
      if (t.closed || this.t !== t || this.ended || t.authenticated) return;
      if (pairs) {
        t.pairStats = pairs;
        this._updateConnectionSummary(t);
        let phase = 'discovering';
        if (t.dc?.readyState === 'open' || t.open) phase = 'verifying';
        else if (t.remoteSet && pairs.total > 0) phase = 'checking';
        this._emitConnectionProgress(t, phase);
      }
      if (!t.closed && !t.authenticated && !t.open && this.t === t) {
        t.monitorTimer = setTimeout(poll, CONNECTION_LIMITS.progressPollMs);
      }
    };
    void poll();
  }

  _signalingDelta() {
    return diffSignalingDiagnostics(this.signalingDiagnostics, this.signalAttemptBaseline);
  }

  _emitConnectionProgress(t, phase) {
    if (!t || t !== this.t || t.closed) return;
    const summary = t.iceSummary || null;
    const signaling = this._signalingDelta();
    const signature = `${phase}:${summary ? JSON.stringify(summary) : ''}:${signaling ? JSON.stringify(signaling) : ''}`;
    if (t.lastProgressSignature === signature) return;
    t.lastProgressSignature = signature;
    const detail = { attempt: t.attempt, initiator: t.offerer, phase };
    if (summary) detail.summary = summary;
    if (signaling) detail.signaling = signaling;
    this.emit('connection-progress', detail);
  }

  _emitConnectionTrace(code, { attempt = this.attemptSeq + 1, initiator = null } = {}) {
    const detail = { code, attempt };
    if (initiator === 'h' || initiator === 'g') detail.initiator = initiator;
    this.emit('connection-trace', detail);
  }

  _emitRetryProgress(initiator) {
    this.emit('connection-progress', {
      attempt: this.attemptSeq + 1, initiator, phase: 'retrying',
    });
  }

  _emitConnectionFailure(t, reason, trigger = null) {
    if (!t || t.failureReported) return;
    t.failureReported = true;
    const detail = { attempt: t.attempt, reason };
    if (trigger) detail.trigger = normalizeConnectionTrigger(trigger);
    if (t.exchange) detail.exchange = snapshotCandidateExchange(t.exchange);
    const signaling = this._signalingDelta();
    if (signaling) detail.signaling = signaling;
    this.emit('connection-failure', detail);
  }

  _classifyTransportFailure(t, reason) {
    if (t.authenticated) return CONNECTION_FAILURE.LOST;
    if (reason === 'offer_timeout' || reason === 'answer_failed'
      || reason === 'answer_invalid' || reason === 'offer_failed' || reason === 'ice_signal_failed') {
      return CONNECTION_FAILURE.SETUP;
    }
    if (reason === 'auth_timeout' || reason === 'channel_closed' || t.dc?.readyState === 'open' || t.open) {
      return CONNECTION_FAILURE.VERIFICATION;
    }
    if (!t.remoteSet) return CONNECTION_FAILURE.SETUP;
    return classifyConnectionFailure('connect', t.iceSummary);
  }

  _startNextAttempt(initiator) {
    if (this.ended || this.capabilityRejected || !this._peerCapable() || this.role !== 'h' || this.t) return;
    if (!this.signalOnline || !this.peerOnline) {
      this._emitConnectionTrace('retry-waiting', { attempt: this.attemptSeq + 1, initiator });
      return;
    }
    if (initiator === 'g') this._requestGuestOffer();
    else this._startHostOffer();
  }

  _requestGuestOffer() {
    if (this.ended || this.capabilityRejected || !this._peerCapable() || this.role !== 'h' || this.t || this.pendingGuestGrant || !this.signalOnline || !this.peerOnline) return;
    const attempt = this.attemptSeq + 1;
    this.lastAttemptInitiator = 'g';
    const grant = randomId(8);
    this.pendingGuestGrant = grant;
    if (!this._signal({ t: 'offer_request', grant })) {
      this._emitConnectionTrace('grant-signal-failed', { attempt, initiator: 'g' });
      this._clearGuestGrant();
      this._scheduleRetry();
      return;
    }
    this._emitConnectionTrace('grant-sent', { attempt, initiator: 'g' });
    // Keep the single-use grant valid for the full signaling budget so a slow
    // mobile offer can still be accepted; it is consumed or cancelled on every
    // other lifecycle transition.
    this.guestGrantTimer = setTimeout(() => {
      this.guestGrantTimer = null;
      if (!this.ended && this.pendingGuestGrant) {
        this._emitConnectionTrace('grant-expired', { attempt, initiator: 'g' });
        this._clearGuestGrant();
        this._scheduleRetry();
      }
    }, CONNECTION_LIMITS.signalingTimeoutMs);
  }

  _clearGuestGrant() {
    this._clearTimer(this, 'guestGrantTimer');
    this.pendingGuestGrant = null;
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
      this._clearTimer(t, 'connectTimer');
      this._emitConnectionProgress(t, 'verifying');
      this._startAuthTimer(t);
      if (this.role === 'h') {
        t.readyPromise = this._hostChannelReady(t);
        t.readyPromise.catch(() => {
          if (this.t === t && !t.closed) this._transportLost(t, 'hello_failed');
        });
      }
    };
    dc.onmessage = (ev) => {
      if (this.t !== t || t.closed || this.ended) return;
      const size = typeof ev.data === 'string' ? ev.data.length : (ev.data?.byteLength ?? 0);
      if (t.inboundFrames >= MAX_INBOUND_FRAMES || t.inboundBytes + size > MAX_INBOUND_BYTES) {
        this._fatal('receive_queue_limit');
        return;
      }
      t.inboundFrames += 1;
      t.inboundBytes += size;
      t.rxChain = t.rxChain
        .then(async () => {
          if (t.readyPromise) await t.readyPromise;
          if (t.closed || this.t !== t) return;
          await this._onChannelMessage(t, ev.data);
        })
        .catch((err) => {
          if (this.t === t && !t.closed) this._protocolFailure(err);
        })
        .finally(() => {
          t.inboundFrames -= 1;
          t.inboundBytes -= size;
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
    this._clearTimer(t, 'connectTimer');
    this._clearTimer(t, 'monitorTimer');
    this._clearTimer(t, 'authTimer');
    this._clearTimer(t, 'disconnectTimer');
    if (this.role === 'h') this._clearGuestGrant();
    this.retryAttempts = 0;
    this.authCount += 1;
    this.emit('transport', { state: 'online', attempt: t.attempt });
    this._reportConnected(t);
    if (this.role === 'h') {
      this.pendingUpdate = null;
      this.resumeSent = false;
      this.initialPendingSync = false;
      if (this.authCount === 1) {
        this.manifestAccepted = false;
        this.guestRev = 0;
        this.guestFiles = new Map();
        this.initialOfferedRevs = new Set();
        void this._sendManifest(t);
      }
      // Later transports wait for the guest's authenticated resume_state.
    } else if (this.authCount > 1) {
      void this._sendResumeState(t, true);
    }
  }

  async _sendManifest(t) {
    if (this.ended || t.closed || t !== this.t || !t.authenticated) return;
    this.initialOfferedRevs.add(this.manifest.rev);
    await this._queueControl(t, { t: 'manifest', rev: this.manifest.rev, files: this.manifest.files });
  }

  async _sendResumeState(t, resendRequests = false) {
    try {
      const state = await this._buildResumeState();
      if (this.ended || !state || t.closed || t !== this.t) return;
      await this._queueControl(t, state);
      if (resendRequests && this.manifestState === 'accepted' && state.accepted) await this._sendRequestedFiles(t);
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
      t.hostSentControls = (t.hostSentControls || 0) + 1;
      t.hostSentControlBytes = (t.hostSentControlBytes || 0) + frame.byteLength;
      return true;
    });
    t.txChain = run.catch(() => {
      if (this.t === t && !t.closed) this._transportLost(t, 'control_send_failed');
      return false;
    });
    return t.txChain;
  }

  // ------------------------------------------------------------- receive path

  _allowGuestControl(t, frameLength) {
    // Each ACK batch and each file attempt (final ACK plus file_done) earns one
    // frame and 1 KiB of byte allowance; host-sent controls earn a response.
    const credits = Math.floor((t.sentRecords || 0) / ACK_EVERY) + 2 * (t.fileAttempts || 0);
    const allowedFrames = MAX_GUEST_CONTROL_OVERHEAD_FRAMES + (t.hostSentControls || 0) + credits;
    const allowedBytes = MAX_GUEST_CONTROL_OVERHEAD_BYTES + (t.hostSentControlBytes || 0)
      + credits * MAX_GUEST_CONTROL_BYTES_PER_CREDIT;
    const count = (t.guestControlCount || 0) + 1;
    const bytes = (t.guestControlBytes || 0) + frameLength;
    if (count > allowedFrames || bytes > allowedBytes) return false;
    t.guestControlCount = count;
    t.guestControlBytes = bytes;
    return true;
  }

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
    if (this.role === 'h' && !this._allowGuestControl(t, frame.length)) fail('control_limit');
    const object = await decodeControl(t.ctrlRecvKey, this.transcriptHash, frame, t.recvCounter);
    t.recvCounter += 1;
    if (!t.peerAuth) {
      await this._onAuth(t, object);
      return;
    }
    if (object.t === 'auth') fail('auth_repeat');
    if (this.ended) return;
    if (this.role === 'g') {
      t.hostControlCount += 1;
      this.hostControlTotal += 1;
      if (t.hostControlCount > MAX_HOST_CONTROL_FRAMES || this.hostControlTotal > MAX_HOST_SESSION_CONTROL_FRAMES) {
        fail('control_limit');
      }
    }
    await this._dispatchControl(t, object);
  }

  async _onHello(t, data) {
    if (this.role !== 'g' || t !== this.t || t.closed || t.transportId || !t.open) fail('hello_state');
    const m = HELLO_RE.exec(data);
    if (!m) fail('hello_format');
    const id = b64uDecode(m[1]);
    if (!id || id.length !== 16) fail('hello_format');
    const key = b64uEncode(id);
    if (this.seenTransportIds.has(key)) fail('transport_replay');
    if (this.seenTransportIds.size >= MAX_TRANSPORTS) fail('transport_limit');
    this.seenTransportIds.add(key);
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
        case 'manifest_update_ok': this._handleManifestUpdateOk(t, object); return;
        case 'file_request': this._handleFileRequest(t, object); return;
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
      case 'manifest': return this._handleManifest(t, object);
      case 'manifest_update': return this._handleManifestUpdate(t, object);
      case 'paused':
        if (!exactKeys(object, ['t'])) fail('paused_format');
        if (this.manifestState !== 'accepted' || this.completed) fail('paused_state');
        if (!this.guestPaused) {
          this.guestPaused = true;
          this.emit('paused', {});
        }
        return;
      case 'resume_please':
        if (!exactKeys(object, ['t'])) fail('resume_please_format');
        if (this.manifestState !== 'accepted' || !this.guestPaused) fail('resume_state');
        this.guestPauseCycles += 1;
        if (this.guestPauseCycles > MAX_PAUSE_CYCLES) fail('pause_limit');
        this.guestPaused = false;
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

  _hostLedger(fileId, size) {
    let ledger = this.hostFileLedger.get(fileId);
    if (!ledger) {
      ledger = { maxEpoch: -1, decoyBudget: maxDecoysForBytes(size) };
      this.hostFileLedger.set(fileId, ledger);
    }
    return ledger;
  }

  _ensureHostLedgers(manifest) {
    for (const f of manifest?.files || []) this._hostLedger(f.id, f.size);
  }

  _hostAnyKeyUsed() {
    for (const ledger of this.hostFileLedger.values()) if (ledger.maxEpoch >= 0) return true;
    return false;
  }

  _validateLedgerEntries(entries) {
    for (const entry of entries) {
      if (entry.verified) continue;
      const ledger = this.hostFileLedger.get(entry.id);
      if (ledger && ledger.maxEpoch >= 0 && entry.epoch <= ledger.maxEpoch) fail('resume_epoch');
    }
  }

  _validateLedgerStates(states, manifest) {
    for (const f of manifest.files) {
      const state = states.get(f.id);
      if (!state || state.verified) continue;
      const ledger = this._hostLedger(f.id, f.size);
      if (ledger.maxEpoch >= 0 && state.epoch <= ledger.maxEpoch) fail('resume_epoch');
    }
  }

  _handleManifestOk(t, object) {
    validateManifestOk(object);
    if (!this.initialOfferedRevs.has(object.rev) || object.rev > this.manifest.rev) fail('manifest_ok_state');
    this._ensureHostLedgers(this.manifest);
    if (this.manifestAccepted) {
      if (this._hostAnyKeyUsed()) fail('manifest_ok_state');
      // A stale manifest_ok can cross a list replacement sent while the
      // guest was reviewing an earlier snapshot. Treat a higher offered
      // revision from that sequence as the pending guest's consent.
      if (!this.initialPendingSync || object.rev <= this.guestRev) fail('manifest_ok_state');
      this.guestRev = object.rev;
      this.guestFiles = new Map();
      if (this.guestRev === this.manifest.rev) {
        this.initialPendingSync = false;
        this.paused = false;
        this.pauseRequested = false;
        this.pendingResume = false;
        this.resumeSent = false;
        this.completed = false;
        for (const f of this.manifest.files) this.guestFiles.set(f.id, { bytes: 0, epoch: 0, verified: false });
        this._startRunner(t);
      } else if (!this.initialOfferedRevs.has(this.manifest.rev)) {
        void this._sendManifest(t);
      }
      return;
    }
    this.manifestAccepted = true;
    this.everAcceptedManifest = true;
    this.guestRev = object.rev;
    this.paused = false;
    this.pauseRequested = false;
    this.pendingResume = false;
    this.resumeSent = false;
    this.completed = false;
    this.guestFiles = new Map();
    this.emit('manifest-accepted', { resumed: false });
    if (this.guestRev === this.manifest.rev) {
      this.initialPendingSync = false;
      for (const f of this.manifest.files) this.guestFiles.set(f.id, { bytes: 0, epoch: 0, verified: false });
      this._startRunner(t);
    } else {
      // The host list changed while the guest was reviewing an older snapshot.
      this.initialPendingSync = true;
      if (!this.initialOfferedRevs.has(this.manifest.rev)) void this._sendManifest(t);
    }
  }

  _handleManifestUpdateOk(t, object) {
    validateManifestUpdateOk(object);
    let states;
    if (this.pendingUpdate) {
      const pending = this.pendingUpdate;
      if (object.rev !== pending.rev || object.files.length !== pending.files.length) fail('manifest_update_state');
      try {
        states = validateStateList(object.files, pending);
      } catch {
        fail('manifest_update_files');
      }
      this._ensureHostLedgers(pending);
      this._validateLedgerStates(states, pending);
      this.guestFiles = states;
      this._noteVerifiedStates(states);
      this.guestRev = pending.rev;
      this.pendingUpdate = null;
      if (this.guestRev !== this.manifest.rev) {
        this._pumpManifestSync(t);
        return;
      }
      this.initialPendingSync = false;
    } else if (this.initialPendingSync && this.initialOfferedRevs.has(object.rev)) {
      // Guest accepted an older revision, then auto-applied the replacement
      // manifest the host had already sent before seeing that acceptance.
      if (object.rev > this.manifest.rev) fail('manifest_update_state');
      if (object.rev < this.manifest.rev) return;
      if (object.files.length !== this.manifest.files.length) fail('manifest_update_state');
      try {
        states = validateStateList(object.files, this.manifest);
      } catch {
        fail('manifest_update_files');
      }
      this._ensureHostLedgers(this.manifest);
      this._validateLedgerStates(states, this.manifest);
      this.guestFiles = states;
      this._noteVerifiedStates(states);
      this.guestRev = object.rev;
      this.initialPendingSync = false;
    } else {
      fail('manifest_update_state');
    }
    if (this._completeSyncedIfDone()) return;
    this.completed = false;
    this._afterSynced(t);
  }

  _handleResumeState(t, object) {
    validateResumeState(object);
    if (t.runner) fail('resume_unexpected');
    if (!object.accepted) {
      if (object.files.length !== 0) fail('resume_state');
      if (this.everAcceptedManifest || this.manifestAccepted || this._hostAnyKeyUsed()) fail('resume_reset');
      this.manifestAccepted = false;
      this.guestFiles = new Map();
      this.guestRev = 0;
      this.pendingUpdate = null;
      this.initialPendingSync = false;
      this.pendingResume = false;
      this.resumeSent = false;
      this.completed = false;
      this.initialOfferedRevs = new Set();
      void this._sendManifest(t);
      return;
    }
    const entries = validateStateEntries(object.files);
    this._validateLedgerEntries(entries);
    if (object.rev > this.manifest.rev) fail('resume_rev');
    if (object.rev < this.manifest.rev) {
      if (object.rev === 0) fail('resume_rev');
      const wasAccepted = this.manifestAccepted;
      this.manifestAccepted = true;
      this.everAcceptedManifest = true;
      this.guestRev = object.rev;
      this.guestFiles = new Map();
      this.initialPendingSync = false;
      this.resumeSent = false;
      if (!wasAccepted) this.emit('manifest-accepted', { resumed: true });
      // If a manifest_update is already in flight, wait for its ok before
      // deciding whether another newer snapshot still has to be sent.
      if (!this.pendingUpdate) this._pumpManifestSync(t);
      return;
    }
    if (object.rev === 0) fail('resume_rev');
    this._ensureHostLedgers(this.manifest);
    const states = validateStateList(entries, this.manifest);
    this._validateLedgerStates(states, this.manifest);
    const wasAccepted = this.manifestAccepted;
    this.manifestAccepted = true;
    this.everAcceptedManifest = true;
    this.guestRev = object.rev;
    this.guestFiles = states;
    this._noteVerifiedStates(states);
    this.pendingUpdate = null;
    this.initialPendingSync = false;
    this.resumeSent = false;
    if (!wasAccepted) this.emit('manifest-accepted', { resumed: true });
    if (this._completeSyncedIfDone()) return;
    if (this.paused) {
      if (this.pendingResume) {
        this.pendingResume = false;
        this.paused = false;
        this.emit('resumed', {});
        this._emitHostProgress(null, null);
        this._startRunner(t);
      } else {
        // Keep the newly reconnected guest in sync with the host's paused UI.
        void this._queueControl(t, { t: 'paused' });
      }
      return;
    }
    this.pendingResume = false;
    this.completed = false;
    this._emitHostProgress(null, null);
    this._startRunner(t);
  }

  _handleFileRequest(t, object) {
    validateFileRequest(object);
    if (!this.manifestAccepted) fail('file_request_state');
    const file = this.manifest.files.find((f) => f.id === object.fileId);
    // A request can cross a manifest update that removed its file. It grants
    // no authorization for anything else and is ignored as stale.
    if (!file) return;
    const gs = this.guestFiles.get(file.id);
    if (!gs) fail('state');
    if (gs.verified || this.hostRequested.has(file.id)) return;
    this.hostRequested.add(file.id);
    this.emit('file-requested', { fileId: file.id });
    if (!this.paused && !this._isSyncing()) this._startRunner(t);
  }

  _handleAck(t, object) {
    validateAck(object);
    const runner = t.runner;
    if (!runner || !runner.file) {
      // ACKs sent for records processed just before an update crossed the
      // channel are harmless while the host is waiting for manifest_update_ok,
      // but the allowance is bounded so a guest cannot flood stale controls.
      if (!runner && this._isSyncing()) {
        t.ignoredSyncControls = (t.ignoredSyncControls || 0) + 1;
        if (t.ignoredSyncControls > MAX_IGNORED_SYNC_CONTROLS) fail('control_limit');
        return;
      }
      fail('unexpected_ack');
    }
    if (object.fileId !== runner.file.id || object.epoch !== runner.epoch) fail('ack_epoch');
    if (object.next <= runner.acked || object.next > runner.sent) fail('ack_range');
    const delta = object.next - runner.acked;
    const finalAck = runner.endSent && object.next === runner.totalRecords;
    if (delta !== ACK_EVERY && !(finalAck && delta < ACK_EVERY)) fail('ack_cadence');
    if (!Array.isArray(runner.recordLengths) || delta > runner.recordLengths.length) fail('ack_range');
    let expectedBytes = runner.ackedBytes;
    for (let i = 0; i < delta; i += 1) expectedBytes += runner.recordLengths[i];
    if (object.bytes !== expectedBytes || object.bytes > runner.file.size) fail('ack_bytes');
    runner.ackCount += 1;
    if (runner.ackCount > Math.ceil(runner.totalRecords / ACK_EVERY) + 4) fail('ack_limit');
    runner.recordLengths.splice(0, object.next - runner.acked);
    runner.acked = object.next;
    runner.ackedBytes = expectedBytes;
    runner.bytes = expectedBytes;
    this._notifyRunner(runner);
    this._emitHostProgress(runner, runner.file);
  }

  _handleFileDone(t, object) {
    validateFileDone(object);
    const runner = t.runner;
    if (!runner || !runner.file) {
      if (!runner && this._isSyncing()) {
        t.ignoredSyncControls = (t.ignoredSyncControls || 0) + 1;
        if (t.ignoredSyncControls > MAX_IGNORED_SYNC_CONTROLS) fail('control_limit');
        return;
      }
      fail('unexpected_file_done');
    }
    if (object.fileId !== runner.file.id || object.epoch !== runner.epoch || runner.fileDoneResolved) fail('file_done_state');
    if (!runner.endSent || runner.sent !== runner.totalRecords || runner.acked !== runner.sent
      || runner.bytes !== runner.file.size) fail('file_done_state');
    runner.fileDoneResolved = true;
    runner.resolveFileDone(true);
    this._notifyRunner(runner);
  }

  _emitHostProgress(runner, file) {
    let totalBytes = 0;
    let totalSize = 0;
    for (const f of this.manifest?.files || []) {
      totalSize += f.size;
      const gs = this.guestFiles?.get(f.id);
      if (gs?.verified) totalBytes += f.size;
      else if (runner && file && f.id === file.id) totalBytes += Math.min(runner.bytes, f.size);
      else if (gs) totalBytes += Math.min(gs.bytes, f.size);
    }
    this.emit('progress', { fileId: file?.id ?? 0, bytes: runner?.bytes ?? 0, size: file?.size ?? 0, totalBytes, totalSize });
  }

  _nextRequestedFile() {
    for (const file of this.manifest.files) {
      if (!this.hostRequested.has(file.id)) continue;
      const gs = this.guestFiles.get(file.id);
      if (!gs) fail('state');
      if (!gs.verified) return { file, gs };
    }
    return null;
  }

  _startRunner(t) {
    if (this.role !== 'h' || t.closed || t !== this.t || t.runner || !t.authenticated || !this.manifestAccepted) return;
    if (this.paused || this._isSyncing()) return;
    if (!this._nextRequestedFile()) return;
    const runner = {
      t, cancelled: false, waiters: new Set(), file: null, epoch: 0, key: null, sent: 0, acked: 0,
      bytes: 0, ackedBytes: 0, recordLengths: [], totalRecords: 0, endSent: false, ackCount: 0,
      fileDoneResolved: false, resolveFileDone: null, fileDonePromise: null,
    };
    t.runner = runner;
    (async () => {
      try {
        for (;;) {
          if (runner.cancelled || t.closed || t !== this.t) return;
          if (this._isSyncing()) return;
          if (this.pauseRequested) {
            await this._performPause(t, runner);
            return;
          }
          const next = this._nextRequestedFile();
          if (!next) break;
          await this._runOneFile(t, runner, next.file, next.gs);
          if (runner.cancelled || t.closed || t !== this.t) return;
        }
        if (runner.cancelled) return;
        if (t.runner === runner) t.runner = null;
        if (this._completeSyncedIfDone()) return;
        this._emitHostProgress(null, null);
        this.emit('transfer-idle', {});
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
    const ledger = this._hostLedger(file.id, file.size);
    if (ledger.maxEpoch >= 0 && epoch <= ledger.maxEpoch) fail('resume_epoch');
    const start = gs.bytes;
    const remaining = file.size - start;
    const dataRecords = Math.ceil(remaining / MAX_DATA_CHUNK);
    const wantedDecoys = decoyCount(this.paddingMode, remaining, randomUnit());
    const decoys = Math.min(wantedDecoys, ledger.decoyBudget);
    ledger.decoyBudget -= decoys;
    ledger.maxEpoch = epoch;
    const total = dataRecords + decoys + 1; // END is always last
    const allowed = dataRecords + maxDecoysForBytes(remaining) + 3;
    if (total > allowed) fail('padding');
    const preEnd = total - 1;
    const decoySet = new Set();
    while (decoySet.size < decoys) decoySet.add(Math.floor(randomUnit() * preEnd));
    const key = await deriveFileKey(this.masterKey, this.transcriptHash, file.id, epoch);
    if (runner.cancelled || t.closed || t !== this.t) return;

    Object.assign(runner, {
      file, epoch, key, sent: 0, acked: 0, bytes: start, ackedBytes: start, recordLengths: [],
      totalRecords: total, endSent: false, ackCount: 0, fileDoneResolved: false, resolveFileDone: null,
    });
    runner.fileDonePromise = new Promise((resolve) => { runner.resolveFileDone = resolve; });
    t.fileAttempts = (t.fileAttempts || 0) + 1;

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
      // Guest ACKs every eight records and after END. Finish the current ACK
      // batch so a requested pause can drain without deadlocking on a partial
      // batch that would otherwise never be acknowledged.
      if (this.pauseRequested && (runner.sent % ACK_EVERY === 0 || runner.endSent)) {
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
      runner.recordLengths.push(data.length);
      runner.sent += 1;
      t.sentRecords = (t.sentRecords || 0) + 1;
      if (kind === RECORD_END) runner.endSent = true;
      index += 1;
    }

    const ok = await runner.fileDonePromise;
    if (!ok || runner.cancelled || t.closed || t !== this.t) return;
    gs.verified = true;
    gs.bytes = file.size;
    this.everVerifiedFile = true;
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
      bytes: 0, sink: null, verified: false, blob: null, epoch: 0, recordCount: 0, noiseCount: 0,
      epochStartBytes: 0, key: null, keyEpoch: -1, merkle: new MerkleAccumulator(file.size), requested: false,
    };
  }

  _highestId(files) {
    let highest = this.highestFileId;
    for (const f of files || []) if (f.id > highest) highest = f.id;
    return highest;
  }

  async _handleManifest(t, object) {
    if (this.manifestState === 'declined') fail('manifest_state');
    let manifest;
    try {
      manifest = validateManifest(object);
    } catch (err) {
      fail(err && typeof err.code === 'string' && /^manifest_/.test(err.code) ? err.code : 'manifest_invalid');
    }
    if (this.manifestState === 'accepted') {
      if (JSON.stringify(this.manifest) === JSON.stringify(manifest)) return;
      // The host may have queued a replacement snapshot while we accepted an
      // older pending one; apply it as the equivalent list update.
      await this._handleManifestUpdate(t, { t: 'manifest_update', rev: manifest.rev, files: manifest.files });
      return;
    }
    if (this.manifestState === 'pending') {
      if (JSON.stringify(this.manifest) === JSON.stringify(manifest)) return;
      try {
        validateManifestTransition(this.manifest, manifest, this.highestFileId);
      } catch (err) {
        fail(err && typeof err.code === 'string' && /^manifest_/.test(err.code) ? err.code : 'manifest_changed');
      }
      this.highestFileId = this._highestId(manifest.files);
      this.manifest = manifest;
      this.guestFiles = new Map();
      for (const f of manifest.files) this.guestFiles.set(f.id, this._newGuestFileState(f));
      this.emit('manifest', { manifest });
      return;
    }
    this.highestFileId = this._highestId(manifest.files);
    this.manifest = manifest;
    this.manifestState = 'pending';
    this.guestFiles = new Map();
    for (const f of manifest.files) this.guestFiles.set(f.id, this._newGuestFileState(f));
    this.emit('manifest', { manifest });
  }

  /** Guest accepts the initial manifest after its pre-join acknowledgement. */
  acceptManifest() {
    if (this.role !== 'g' || this.ended || this.manifestState !== 'pending') return false;
    this.manifestState = 'accepted';
    this.completed = false;
    this.everVerifiedFile = false;
    this.guestPaused = false;
    this.guestFiles = new Map();
    for (const f of this.manifest.files) this.guestFiles.set(f.id, this._newGuestFileState(f));
    const t = this.t;
    if (t && t.authenticated) void this._queueControl(t, { t: 'manifest_ok', rev: this.manifest.rev });
    return true;
  }

  /**
   * Guest: authorise one manifest file for transfer. This is a local user
   * decision; no file data moves until it is made. Returns false when the file
   * is not currently available or no authenticated transport can carry it.
   */
  requestFile(fileId) {
    if (this.role !== 'g' || this.ended || this.manifestState !== 'accepted') return false;
    const file = this.manifest.files.find((f) => f.id === fileId);
    if (!file) return false;
    const st = this.guestFiles.get(fileId);
    if (!st || st.verified) return false;
    const t = this.t;
    if (!t || t.closed || !t.authenticated) return false;
    if (st.requested) return true;
    st.requested = true;
    void this._queueControl(t, { t: 'file_request', fileId });
    return true;
  }

  async _sendRequestedFiles(t) {
    if (this.role !== 'g' || this.manifestState !== 'accepted' || this.ended) return;
    for (const file of this.manifest.files) {
      const st = this.guestFiles.get(file.id);
      if (!st || st.verified || !st.requested) continue;
      if (t.closed || t !== this.t || this.ended) return;
      await this._queueControl(t, { t: 'file_request', fileId: file.id });
    }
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

  _bumpEpochsForUnverified(exceptIds = null) {
    for (const f of this.manifest.files) {
      if (exceptIds && exceptIds.has(f.id)) continue;
      const st = this.guestFiles.get(f.id);
      if (!st) fail('state_bump');
      if (st.verified) continue;
      if (st.epoch >= 0xffffffff) fail('epoch_exhausted');
      st.epoch += 1;
      st.recordCount = 0;
      st.epochStartBytes = st.bytes;
      st.key = null;
      st.keyEpoch = -1;
    }
  }

  _buildStateList() {
    return this.manifest.files.map((f) => {
      const st = this.guestFiles.get(f.id);
      if (!st) fail('state_list');
      if (st.verified) return { id: f.id, verified: true, bytes: f.size, epoch: 0 };
      return { id: f.id, verified: false, bytes: st.bytes, epoch: st.epoch };
    });
  }

  _discardRetired(entry) {
    if (!entry) return;
    const sink = entry.state?.sink;
    if (entry.state) {
      entry.state.sink = null;
      entry.state.blob = null;
    }
    if (sink) void Promise.resolve(sink.discard()).catch(() => {});
  }

  /** Guest app: keep a verified removed file whose local download must remain available. */
  retainRemovedFile(fileId) {
    const entry = this.removedFiles.get(fileId);
    if (entry) entry.retained = true;
  }

  /** Guest app: release a verified removed file that was not downloaded (or whose save failed). */
  releaseRemovedFile(fileId) {
    const entry = this.removedFiles.get(fileId);
    if (!entry) return;
    this.removedFiles.delete(fileId);
    this._discardRetired(entry);
  }

  async _handleManifestUpdate(t, object) {
    if (this.role !== 'g' || this.manifestState !== 'accepted') fail('manifest_state');
    let update;
    try {
      update = validateManifestUpdate(object, this.manifest, this.highestFileId);
    } catch (err) {
      fail(err && typeof err.code === 'string' && /^manifest_/.test(err.code) ? err.code : 'manifest_invalid');
    }
    await this._settlePendingData();
    if (this.ended || t.closed || t !== this.t) return;
    const previous = this.manifest;
    const next = { t: 'manifest', rev: update.rev, files: update.files };
    const prevById = new Map(previous.files.map((f) => [f.id, f]));
    const nextById = new Map(next.files.map((f) => [f.id, f]));
    const added = next.files.filter((f) => !prevById.has(f.id)).map((f) => f.id);
    const removed = previous.files.filter((f) => !nextById.has(f.id)).map((f) => f.id);
    for (const id of removed) {
      const st = this.guestFiles.get(id);
      if (!st) fail('state_remove');
      this.guestFiles.delete(id);
      if (!st.verified) {
        const sink = st.sink;
        st.sink = null;
        st.merkle = null;
        if (sink) {
          try { await sink.discard(); } catch { /* removed partial data is discarded best-effort */ }
        }
      } else {
        this.removedFiles.set(id, { state: st, retained: false });
      }
    }
    for (const f of next.files) {
      if (!prevById.has(f.id)) {
        this.guestFiles.set(f.id, this._newGuestFileState(f));
      }
    }
    // Existing unverified files resume in a fresh epoch; new files start at 0.
    this.manifest = next;
    this._bumpEpochsForUnverified(new Set(added));
    this.highestFileId = this._highestId(next.files);
    if (added.length > 0) this.completed = false;
    const stateList = this._buildStateList();
    this.emit('manifest-update', { manifest: next, added, removed });
    for (const id of removed) {
      const entry = this.removedFiles.get(id);
      if (entry && !entry.retained) {
        this.removedFiles.delete(id);
        this._discardRetired(entry);
      }
    }
    if (this.ended || t.closed || t !== this.t) return;
    await this._queueControl(t, { t: 'manifest_update_ok', rev: next.rev, files: stateList });
    if (this.ended) return;
    this._markComplete(this.everVerifiedFile && this._allFilesVerified());
  }

  async _buildResumeState() {
    // An old transport may still be writing its last authenticated chunk when
    // the replacement transport authenticates. Resume only after that write
    // settles so the reported offset matches the staged bytes.
    await this._settlePendingData();
    if (this.ended || !this.manifest || this.manifestState !== 'accepted') {
      return { t: 'resume_state', accepted: false, rev: this.manifest?.rev ?? 0, files: [] };
    }
    this._bumpEpochsForUnverified();
    return { t: 'resume_state', accepted: true, rev: this.manifest.rev, files: this._buildStateList() };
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

    const file = this.manifest.files.find((f) => f.id === fileId);
    if (!file) fail('unexpected_data');
    const st = this.guestFiles.get(fileId);
    if (!st) fail('state_data');
    if (st.verified || !st.requested) fail('data_request');
    if (epoch !== st.epoch || counter !== st.recordCount) fail('data_header');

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
          if (!st.sink || typeof st.sink.append !== 'function' || typeof st.sink.flush !== 'function'
            || typeof st.sink.commit !== 'function' || typeof st.sink.discard !== 'function') {
            throw new Error('invalid_sink');
          }
        } catch (err) {
          this._storageFailure();
          return;
        }
      }
      try {
        await st.sink.append(rec.data);
      } catch (err) {
        this._storageFailure();
        return;
      }
      st.bytes += rec.data.length;
      await st.merkle.update(rec.data);
      if (t.closed || t !== this.t || this.ended) return;
    } else if (rec.kind === RECORD_NOISE) {
      st.noiseCount += 1;
      if (st.noiseCount > maxDecoysForBytes(file.size)) fail('data_bound');
    } else if (rec.kind === RECORD_END) {
      if (st.bytes !== file.size) fail('file_incomplete');
      const actual = await st.merkle.finalize();
      const expected = b64uDecode(file.root);
      if (!expected || !timingSafeEqual(actual, expected)) fail('file_integrity');
      if (!st.sink) {
        try {
          st.sink = await this.createFileSink(file.id, file.size);
          if (!st.sink || typeof st.sink.flush !== 'function' || typeof st.sink.commit !== 'function' || typeof st.sink.discard !== 'function') {
            throw new Error('invalid_sink');
          }
        } catch (err) {
          this._storageFailure();
          return;
        }
      }
      let blob;
      try {
        blob = await st.sink.commit();
      } catch (err) {
        this._storageFailure();
        return;
      }
      if (!(blob instanceof Blob) || blob.size !== file.size) {
        this._storageFailure();
        return;
      }
      // Keep the committed sink reference so a later host removal can delete
      // un-downloaded staged bytes; no more data is appended after commit.
      st.merkle = null;
      st.blob = blob;
      st.verified = true;
      st.requested = false;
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
      if (st.sink && !(await this._flushStorage(st))) return;
      await this._queueControl(t, { t: 'ack', fileId: file.id, epoch, next: st.recordCount, bytes: st.bytes });
      if (t.closed || t !== this.t || this.ended) return;
      this._guestProgress(file, st);
    }
  }

  _announceGuestFile(file, st) {
    this.emit('file-ready', { fileId: file.id, name: file.name, blob: st.blob });
    this._guestProgress(file, st);
    this.everVerifiedFile = true;
    this._markComplete(this._allFilesVerified());
  }

  _discardUnverifiedSinks() {
    for (const st of this.guestFiles?.values?.() || []) {
      if (!st || st.verified || !st.sink) continue;
      const sink = st.sink;
      st.sink = null;
      void Promise.resolve(sink.discard()).catch(() => {});
    }
  }

  _discardRemovedFiles() {
    for (const entry of this.removedFiles.values()) this._discardRetired(entry);
    this.removedFiles.clear();
  }

  async _flushStorage(st) {
    if (!st?.sink) return true;
    try {
      await st.sink.flush();
      return true;
    } catch {
      this._storageFailure();
      return false;
    }
  }

  _storageFailure() {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    const t = this.t;
    if (t) this._cancelRunner(t);
    this._discardUnverifiedSinks();
    this._discardRemovedFiles();
    this._teardownTransport(t);
    this.emit('storage-error');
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
    if (this.guestRev === this.manifest.rev && !this.pendingUpdate) {
      this.resumeSent = true;
      void this._queueControl(t, { t: 'resume_please' });
    }
    return true;
  }

  /** End the session, informing the peer when possible. */
  async end() {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    this._discardRemovedFiles();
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
      this._discardRemovedFiles();
      this._teardownTransport(this.t);
      return;
    }
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    this._discardRemovedFiles();
    this._teardownTransport(this.t);
  }

  _terminateFromPeer(event, detail = {}) {
    if (this.ended) return;
    this.ended = true;
    this._cancelRetry();
    this._discardUnverifiedSinks();
    this._discardRemovedFiles();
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
    this._discardRemovedFiles();
    const t = this.t;
    if (t) this._cancelRunner(t);
    // Stop the UI and protocol immediately; a delayed abort must never keep a
    // compromised or flooding peer alive behind a queued control backlog.
    this.emit('fatal', { code });
    if (t && t.authenticated && t === this.t) {
      const abort = this._queueControl(t, { t: 'abort', code });
      const timer = setTimeout(() => this._teardownTransport(t), 250);
      Promise.resolve(abort).finally(() => {
        clearTimeout(timer);
        this._teardownTransport(t);
      });
    } else {
      this._teardownTransport(t);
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
      void this._probeConnectionPath(t, 0);
    }
  }

  _transportLost(t, reason) {
    if (!t || t !== this.t || t.closed) return;
    const failure = this._classifyTransportFailure(t, reason);
    const trigger = failure === CONNECTION_FAILURE.APPLICATION ? CONNECTION_TRIGGER.CANDIDATE_ADD_FAILED : reason;
    if (t.offerer === 'h' || t.offerer === 'g') this.lastAttemptInitiator = t.offerer;
    this._emitConnectionFailure(t, failure, trigger);
    this._teardownTransport(t);
    if (this.ended) return;
    this._setConnectionPath('checking');
    this.emit('transport', { state: 'offline', reason });
    this.signalAttemptBaseline = snapshotSignalingDiagnostics(this.signalingDiagnostics);
    this._scheduleRetry();
  }

  _setConnectionPath(state) {
    if (this.ended || this.connectionPathState === state) return;
    this.connectionPathState = state;
    this.emit('connection-path', { state });
  }

  _reportConnected(t) {
    if (!t || t.closed || !t.authenticated || !t.pathResolved || t.connectedReported) return;
    t.connectedReported = true;
    this.emit('connection-connected', { attempt: t.attempt, family: t.pathFamily });
  }

  async _probeConnectionPath(t, attempt) {
    if (this.ended || !t || t !== this.t || t.closed) return;
    this._clearTimer(t, 'pathTimer');
    let info = null;
    try {
      const stats = await t.pc.getStats();
      if (this.ended || t !== this.t || t.closed) return;
      info = selectedConnectionInfo(stats);
    } catch {
      info = null;
    }
    if (this.ended || t !== this.t || t.closed) return;
    if (info) {
      t.pathResolved = true;
      t.pathFamily = info.family || 'unknown';
      this._setConnectionPath(info.state);
      this._reportConnected(t);
      return;
    }
    if (t.pc.connectionState !== 'connected') return;
    if (attempt + 1 < PATH_PROBE_ATTEMPTS) {
      this._clearTimer(t, 'pathTimer');
      t.pathTimer = setTimeout(() => {
        t.pathTimer = null;
        if (this.t === t && !t.closed && !this.ended && t.pc.connectionState === 'connected') {
          void this._probeConnectionPath(t, attempt + 1);
        }
      }, PATH_PROBE_DELAY_MS);
      return;
    }
    t.pathResolved = true;
    t.pathFamily = 'unknown';
    this._setConnectionPath('unavailable');
    this._reportConnected(t);
  }

  _scheduleRetry() {
    if (this.role !== 'h' || this.ended || this.capabilityRejected || !this._peerCapable() || this.t || this.retryTimer || this.pendingGuestGrant) return;
    const initiator = this.lastAttemptInitiator === 'h' ? 'g' : 'h';
    const attempt = this.attemptSeq + 1;
    if (!this.signalOnline || !this.peerOnline) {
      this._emitConnectionTrace('retry-waiting', { attempt, initiator });
      return;
    }
    this._emitRetryProgress(initiator);
    this._emitConnectionTrace('retry-scheduled', { attempt, initiator });
    const delay = sessionRetryDelay(++this.retryAttempts);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._startNextAttempt(initiator);
    }, delay);
  }

  _teardownTransport(t) {
    if (!t || t.closed) return;
    t.closed = true;
    this._finishGatherWait(t);
    this._clearTimer(t, 'offerTimer');
    this._clearTimer(t, 'connectTimer');
    this._clearTimer(t, 'monitorTimer');
    this._clearTimer(t, 'disconnectTimer');
    this._clearTimer(t, 'pathTimer');
    this._clearTimer(t, 'authTimer');
    this._clearTimer(t, 'gatherTimer');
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
    this._clearCapabilityTimer();
    this._clearGuestGrant();
  }

  _clearTimer(t, name) {
    if (t && t[name]) {
      clearTimeout(t[name]);
      t[name] = null;
    }
  }
}
