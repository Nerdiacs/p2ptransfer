// Host controller: local file preparation, one-time room/identity, verification,
// and the sending side of the encrypted session.
import { el, clear, on } from './dom.js';
import { t, getLocale } from '../i18n/index.js';
import { formatBytes, formatDuration, percent } from './format.js';
import { setNetStatus, errorText, summarizeError } from './chrome.js';
import { RelaySocket } from '../net/signaling.js';
import { generateIdentity, deriveConnection } from '../core/crypto.js';
import { b64uDecode, b64uEncode } from '../core/encoding.js';
import { sanitizeFilename } from '../core/manifest.js';
import { CATEGORIES } from '../strip/report.js';
import { SecureSession } from '../protocol/session.js';

const ALL_STRIP = () => ({ location: true, device: true, dates: true, author: true, software: true, embedded: true });
const EDITABLE = new Set(['idle', 'waiting']);
const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;

function createAnalysisWorker() {
  const url = __WORKER_URL__;
  // Trusted Types requires a narrow policy for the only worker URL we ever load.
  const tt = globalThis.trustedTypes;
  if (tt && typeof tt.createPolicy === 'function') {
    const policy = tt.createPolicy('p2pft-worker', {
      createScriptURL(value) {
        if (value === url) return value;
        throw new TypeError('blocked worker URL');
      },
    });
    return new Worker(policy.createScriptURL(url));
  }
  return new Worker(url);
}
const CLOSED_NOTICE = {
  rejected: 'app.rejectedNotice',
  guest_left: 'app.guestLeftNotice',
  expired: 'app.expiredNotice',
  pending_timeout: 'app.timeoutNotice',
  invalid_request: 'app.invalidRequest',
  bad_message: 'app.roomError',
  rate_limited: 'app.rateLimited',
  busy: 'app.busy',
};

export class HostController {
  constructor(root, config, bg) {
    this.root = root;
    this.config = config;
    this.bg = bg;

    this.phase = 'idle';
    this.autoCreate = true;
    this.files = [];
    this.nextKey = 1;
    this.requestSeq = 0;
    this.globalMode = 'strip';
    this.paddingMode = 'balanced';
    this.notice = null;

    this.room = null;
    this.identity = null;
    this.connection = null;
    this.pendingPub = null;
    this.sas = null;
    this.pendingAccepted = false;
    this.roomAttempt = 0;
    this.roomRetryTimer = null;
    this.autoCreateTimer = null;
    this.linkTimer = null;

    this.relay = null;
    this.connGen = 0;
    this.wsOnline = false;
    this.peerOnline = false;
    this.sessionTicket = null;
    this.reconnectTimer = null;
    this.reconnectDelay = 500;

    this.session = null;
    this.transferFiles = [];
    this.fileStates = new Map();
    this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: 0 };
    this.transportOnline = false;
    this.terminal = null;
    this.destroyed = false;

    this.worker = createAnalysisWorker();
    this.worker.onmessage = (ev) => this.onWorkerResult(ev.data);
    this.worker.onerror = () => this.onWorkerCrash();
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  // ------------------------------------------------------------------ helpers

  allReady() {
    return this.files.length > 0 && this.files.every((f) => f.status === 'ready');
  }

  isEditable() {
    return EDITABLE.has(this.phase);
  }

  totalSize() {
    return this.transferFiles.reduce((sum, f) => sum + f.size, 0);
  }

  dispose() {
    this.destroyed = true;
    this.clearRoomRetry();
    this.clearAutoCreateTimer();
    this.clearLinkTimer();
    this.clearReconnectTimer();
    this.roomAttempt += 1;
    if (this.session) { this.session.dispose(); this.session = null; }
    this.dropRelay();
    try { this.worker.terminate(); } catch { /* ignore */ }
  }

  onLocaleChange() {
    this.render();
    this.updateBg();
    this.updateProgressUI();
  }

  dropRelay() {
    this.connGen += 1;
    const relay = this.relay;
    this.relay = null;
    this.wsOnline = false;
    if (relay) relay.close();
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  clearRoomRetry() {
    if (this.roomRetryTimer) { clearTimeout(this.roomRetryTimer); this.roomRetryTimer = null; }
  }

  clearAutoCreateTimer() {
    if (this.autoCreateTimer) { clearTimeout(this.autoCreateTimer); this.autoCreateTimer = null; }
  }

  // Debounce link creation so rapid edits (for example ticking several custom
  // categories) are not interrupted by the host view switching to "preparing".
  scheduleAutoCreate() {
    this.clearAutoCreateTimer();
    if (this.phase !== 'idle' || !this.autoCreate || !this.allReady()) return;
    this.autoCreateTimer = setTimeout(() => {
      this.autoCreateTimer = null;
      if (!this.destroyed && this.phase === 'idle' && this.autoCreate && this.allReady()) this.createRoom();
    }, 350);
  }

  clearLinkTimer() {
    if (this.linkTimer) { clearInterval(this.linkTimer); this.linkTimer = null; }
  }

  clearRoomState() {
    this.room = null;
    this.identity = null;
    this.connection = null;
    this.pendingPub = null;
    this.sas = null;
    this.pendingAccepted = false;
  }

  // ------------------------------------------------------------- file handling

  addFiles(list) {
    if (!this.isEditable() || this.terminal) return;
    const selected = Array.from(list || []).filter((f) => f instanceof File);
    if (!selected.length) return;
    this.beginEdit();
    this.autoCreate = true;
    for (const file of selected) {
      const entry = {
        key: this.nextKey++, file, mode: this.globalMode === 'keep' ? 'keep' : 'strip',
        strip: ALL_STRIP(), ack: false, status: 'analyzing', requestId: 0, result: null, error: null,
      };
      this.files.push(entry);
      this.queueAnalysis(entry);
    }
    this.onFilesChanged();
  }

  beginEdit() {
    this.notice = null;
    this.clearAutoCreateTimer();
    if (this.phase === 'waiting') this.invalidateWaiting();
  }

  invalidateWaiting() {
    this.clearRoomRetry();
    this.clearAutoCreateTimer();
    this.clearLinkTimer();
    this.roomAttempt += 1;
    this.dropRelay();
    this.clearRoomState();
    this.phase = 'idle';
    this.autoCreate = true;
  }

  removeFile(key) {
    if (!this.isEditable() || this.terminal) return;
    this.beginEdit();
    this.autoCreate = true;
    this.files = this.files.filter((f) => f.key !== key);
    this.onFilesChanged();
  }

  setFileMode(entry, mode) {
    if (!this.isEditable() || this.terminal) return;
    if (!['strip', 'keep', 'custom'].includes(mode)) return;
    this.beginEdit();
    this.autoCreate = true;
    entry.mode = mode;
    if (mode === 'strip') entry.strip = ALL_STRIP();
    else if (mode === 'keep') entry.strip = ALL_STRIP();
    entry.ack = false;
    this.queueAnalysis(entry);
    this.onFilesChanged();
  }

  toggleCategory(entry, category, checked) {
    if (!this.isEditable() || this.terminal || !CATEGORIES.includes(category)) return;
    this.beginEdit();
    this.autoCreate = true;
    entry.mode = 'custom';
    entry.strip = { ...entry.strip, [category]: Boolean(checked) };
    entry.ack = false;
    this.queueAnalysis(entry);
    this.onFilesChanged();
  }

  applyGlobalMode() {
    if (!this.isEditable() || this.terminal || !this.files.length) return;
    this.beginEdit();
    this.autoCreate = true;
    const mode = this.globalMode === 'keep' ? 'keep' : 'strip';
    for (const entry of this.files) {
      entry.mode = mode;
      entry.strip = ALL_STRIP();
      entry.ack = false;
      this.queueAnalysis(entry);
    }
    this.onFilesChanged();
  }

  acknowledge(entry, checked) {
    if (!this.isEditable() || this.terminal) return;
    this.beginEdit();
    this.autoCreate = true;
    entry.ack = Boolean(checked);
    if (entry.status === 'unack' && entry.ack) entry.status = 'ready';
    else if (entry.status === 'ready' && entry.result?.needsAck && !entry.ack) entry.status = 'unack';
    this.onFilesChanged();
  }

  queueAnalysis(entry) {
    entry.requestId = ++this.requestSeq;
    entry.status = 'analyzing';
    entry.error = null;
    entry.ack = false;
    entry.result = null;
    const workerMode = entry.mode === 'keep' ? 'keep' : 'strip';
    const strip = entry.mode === 'strip' ? ALL_STRIP() : { ...entry.strip };
    this.worker.postMessage({
      requestId: entry.requestId, id: entry.key, name: entry.file.name, file: entry.file, mode: workerMode, strip,
    });
  }

  onWorkerResult(res) {
    if (this.destroyed || !res || typeof res !== 'object') return;
    const entry = this.files.find((f) => f.key === res.id);
    if (!entry || entry.requestId !== res.requestId) return;
    if (!res.ok) {
      entry.status = 'error';
      entry.error = res.error || 'analysis_failed';
      entry.result = null;
    } else {
      entry.result = {
        blob: res.blob, root: res.root, name: res.name, size: res.size, format: res.format,
        inspected: Boolean(res.inspected), needsAck: Boolean(res.needsAck), entries: Array.isArray(res.entries) ? res.entries : [],
        notes: Array.isArray(res.notes) ? res.notes : [], error: res.error || null,
      };
      entry.status = res.needsAck ? 'unack' : 'ready';
      entry.ack = false;
      entry.error = null;
    }
    this.onFilesChanged();
  }

  onWorkerCrash() {
    let changed = false;
    for (const entry of this.files) {
      if (entry.status === 'analyzing') {
        entry.status = 'error';
        entry.error = 'analysis_failed';
        entry.result = null;
        changed = true;
      }
    }
    if (changed) this.onFilesChanged();
  }

  onFilesChanged() {
    this.scheduleAutoCreate();
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  // --------------------------------------------------------------- room / relay

  async createRoom() {
    if (this.destroyed || !this.autoCreate || !this.allReady() || !this.isEditable() && this.phase !== 'preparing') return;
    this.clearRoomRetry();
    this.clearAutoCreateTimer();
    this.clearLinkTimer();
    this.clearReconnectTimer();
    this.dropRelay();
    this.clearRoomState();
    const attempt = ++this.roomAttempt;
    this.phase = 'preparing';
    this.render();
    this.updateStatus();
    this.updateBg();
    let identity;
    try {
      identity = await generateIdentity();
    } catch {
      if (attempt === this.roomAttempt && !this.destroyed) this.scheduleRecreate('app.roomError', 1500);
      return;
    }
    if (attempt !== this.roomAttempt || this.phase !== 'preparing' || this.destroyed) return;
    this.identity = identity;
    this.openRelay('create');
  }

  scheduleRecreate(noticeKey, delay) {
    if (this.session || this.destroyed) return;
    this.clearRoomRetry();
    this.clearAutoCreateTimer();
    this.clearLinkTimer();
    this.roomAttempt += 1;
    this.dropRelay();
    this.clearRoomState();
    this.phase = 'preparing';
    this.autoCreate = true;
    if (noticeKey) this.notice = { key: noticeKey };
    this.render();
    this.updateBg();
    this.updateStatus();
    this.roomRetryTimer = setTimeout(() => {
      this.roomRetryTimer = null;
      if (!this.destroyed && this.phase === 'preparing' && this.autoCreate && this.allReady()) this.createRoom();
    }, delay);
  }

  openRelay(purpose) {
    const gen = ++this.connGen;
    const relay = new RelaySocket({
      onOpen: () => {
        if (gen !== this.connGen) return;
        this.wsOnline = true;
        if (purpose === 'create') relay.send({ type: 'create', v: 1 });
        else if (purpose === 'resume' && this.sessionTicket) relay.send({ type: 'resume', ticket: this.sessionTicket });
        this.updateStatus();
      },
      onMessage: (msg) => {
        if (gen !== this.connGen) return;
        this.handleRelayMessage(msg);
      },
      onClose: () => {
        if (gen !== this.connGen) return;
        this.wsOnline = false;
        this.handleRelayClose(purpose);
      },
    });
    this.relay = relay;
    relay.connect();
  }

  handleRelayMessage(msg) {
    switch (msg.type) {
      case 'created': {
        if (this.phase !== 'preparing' || !this.identity || typeof msg.room !== 'string' || !ROOM_RE.test(msg.room)) return;
        const ttl = Number.isFinite(msg.expiresIn) && msg.expiresIn > 0 ? msg.expiresIn : this.config.roomTtl;
        const link = `${location.origin}/t/${msg.room}#k=${b64uEncode(this.identity.publicKeyRaw)}`;
        this.room = { id: msg.room, link, expiresAt: Date.now() + ttl * 1000 };
        this.phase = 'waiting';
        this.notice = null;
        this.clearLinkTimer();
        this.linkTimer = setInterval(() => this.updateLinkExpiry(), 500);
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      }
      case 'request':
        if (this.phase === 'waiting') void this.handleGuestRequest(msg.pub);
        return;
      case 'accepted':
        if (this.phase === 'pending' && this.connection) this.handleAccepted(msg);
        return;
      case 'closed':
        if (this.session) this.handleSessionClosed(msg.reason);
        else if (this.isEditable() || this.phase === 'preparing' || this.phase === 'pending') {
          const key = CLOSED_NOTICE[msg.reason] || 'app.roomError';
          const delay = msg.reason === 'rate_limited' || msg.reason === 'busy' ? 4000 : 600;
          this.scheduleRecreate(key, delay);
        }
        return;
      case 'signal':
      case 'resumed':
      case 'peer_online':
      case 'peer_offline':
      case 'error':
        if (this.session) this.handleSessionRelayMessage(msg);
        return;
      default:
        return;
    }
  }

  handleRelayClose(purpose) {
    if (this.destroyed || this.terminal) return;
    this.clearReconnectTimer();
    if (this.session) {
      this.peerOnline = false;
      this.session.noteSignal(false, false);
      this.scheduleSessionReconnect();
      this.updateStatus();
      return;
    }
    if (this.phase === 'preparing' || this.phase === 'waiting' || this.phase === 'pending') {
      this.scheduleRecreate('app.roomError', purpose === 'create' ? 1200 : 1000);
    }
  }

  updateLinkExpiry() {
    if (this.phase !== 'waiting' || !this.room) return;
    const node = this.root.querySelector('[data-link-expiry]');
    if (!node) return;
    const remaining = Math.max(0, (this.room.expiresAt - Date.now()) / 1000);
    node.textContent = t('app.linkExpires', { time: formatDuration(remaining, getLocale()) });
  }

  async handleGuestRequest(pubText) {
    if (this.phase !== 'waiting' || !this.identity || !this.room) return;
    if (typeof pubText !== 'string') {
      this.invalidGuestRequest();
      return;
    }
    const guestPub = b64uDecode(pubText);
    if (!guestPub || guestPub.length !== 65 || guestPub[0] !== 0x04) {
      this.invalidGuestRequest();
      return;
    }
    const gen = this.connGen;
    const identity = this.identity;
    const roomId = this.room.id;
    let connection;
    try {
      connection = await deriveConnection({ privateKey: identity.privateKey, hostPubRaw: identity.publicKeyRaw, guestPubRaw: guestPub, roomId, role: 'h' });
    } catch {
      this.invalidGuestRequest();
      return;
    }
    if (gen !== this.connGen || this.phase !== 'waiting' || this.identity !== identity || this.destroyed) return;
    this.connection = connection;
    this.pendingPub = guestPub;
    this.sas = connection.sas;
    this.pendingAccepted = false;
    this.phase = 'pending';
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  invalidGuestRequest() {
    if (this.phase !== 'waiting') return;
    this.scheduleRecreate('app.invalidRequest', 800);
  }

  rejectPending() {
    if (this.phase !== 'pending' || this.pendingAccepted) return;
    if (this.relay) this.relay.send({ type: 'decision', accept: false });
    this.scheduleRecreate('app.rejectedNotice', 800);
  }

  acceptPending() {
    if (this.phase !== 'pending' || this.pendingAccepted || !this.relay) return;
    this.pendingAccepted = true;
    this.relay.send({ type: 'decision', accept: true });
    this.render();
    this.updateStatus();
  }

  newLink() {
    if (this.phase !== 'waiting') return;
    this.invalidateWaiting();
    this.autoCreate = true;
    this.createRoom();
  }

  cancelPreparing() {
    if (this.phase !== 'preparing' && this.phase !== 'waiting') return;
    this.autoCreate = false;
    this.clearRoomRetry();
    this.clearAutoCreateTimer();
    this.clearLinkTimer();
    this.roomAttempt += 1;
    this.dropRelay();
    this.clearRoomState();
    this.notice = null;
    this.phase = 'idle';
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  editFiles() {
    if (this.phase !== 'waiting') return;
    this.invalidateWaiting();
    this.autoCreate = false;
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  // ------------------------------------------------------------ session setup

  handleAccepted(msg) {
    if (typeof msg.ticket !== 'string' || msg.ticket.length === 0 || msg.ticket.length > 512) {
      this.scheduleRecreate('app.roomError', 1000);
      return;
    }
    const items = [];
    for (let i = 0; i < this.files.length; i++) {
      const f = this.files[i];
      if (f.status !== 'ready' || !f.result || !(f.result.blob instanceof Blob)) {
        this.scheduleRecreate('app.roomError', 1000);
        return;
      }
      items.push({ id: i + 1, name: f.result.name, size: f.result.size, root: f.result.root, blob: f.result.blob });
    }
    let session;
    try {
      session = new SecureSession({
        role: 'h', connection: this.connection, iceServers: this.config.iceServers,
        sendSignal: (data) => this.sendSignal(data),
        onEvent: (type, detail) => this.onSessionEvent(type, detail),
        files: items, paddingMode: this.paddingMode,
      });
    } catch {
      this.scheduleRecreate('app.roomError', 1200);
      return;
    }
    this.session = session;
    this.sessionTicket = msg.ticket;
    this.transferFiles = items.map(({ id, name, size }) => ({ id, name, size }));
    this.fileStates = new Map(items.map((f) => [f.id, { status: 'queued', bytes: 0 }]));
    const total = items.reduce((sum, f) => sum + f.size, 0);
    this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: total };
    this.pendingAccepted = false;
    this.transportOnline = false;
    this.peerOnline = true;
    this.reconnectDelay = 500;
    this.notice = null;
    this.terminal = null;
    this.phase = 'connecting';
    this.render();
    this.updateBg();
    this.updateStatus();
    session.noteSignal(this.wsOnline, true);
  }

  sendSignal(data) {
    if (!this.relay || !this.wsOnline) return false;
    return this.relay.send({ type: 'signal', data });
  }

  handleSessionRelayMessage(msg) {
    if (!this.session) return;
    switch (msg.type) {
      case 'signal': {
        if (typeof msg.data !== 'string') return;
        let parsed;
        try { parsed = JSON.parse(msg.data); } catch { return; }
        this.session.handleSignal(parsed);
        return;
      }
      case 'peer_offline':
        this.peerOnline = false;
        this.session.noteSignal(this.wsOnline, false);
        this.updateStatus();
        return;
      case 'peer_online':
        this.peerOnline = true;
        this.session.noteSignal(this.wsOnline, true);
        this.updateStatus();
        return;
      case 'error':
        if (msg.code === 'peer_offline') {
          this.peerOnline = false;
          this.session.noteSignal(this.wsOnline, false);
          this.updateStatus();
        }
        return;
      case 'resumed':
        this.wsOnline = true;
        this.peerOnline = Boolean(msg.peerOnline);
        this.reconnectDelay = 500;
        this.session.noteSignal(true, this.peerOnline);
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      default:
        return;
    }
  }

  scheduleSessionReconnect() {
    if (this.destroyed || !this.session || !this.sessionTicket || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || !this.session || !this.sessionTicket) return;
      this.dropRelay();
      this.openRelay('resume');
    }, delay);
  }

  handleSessionClosed(reason) {
    if (!this.session) return;
    if (reason === 'expired' || reason === 'invalid_ticket') {
      this.session.dispose();
      this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.sessionExpiredHost', isError: false });
      return;
    }
    this.dropRelay();
    this.scheduleSessionReconnect();
    this.updateStatus();
  }

  // ------------------------------------------------------------- session events

  onSessionEvent(type, detail = {}) {
    if (this.destroyed) return;
    switch (type) {
      case 'transport':
        this.transportOnline = detail.state === 'online';
        if (this.phase !== 'ended') {
          this.render();
          this.updateBg();
          this.updateStatus();
        }
        return;
      case 'manifest-accepted':
        this.phase = 'transfer';
        for (const [id, st] of this.fileStates) {
          if (st.status !== 'complete') this.fileStates.set(id, { status: 'queued', bytes: 0 });
        }
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      case 'progress': {
        this.progress = detail;
        const fs = this.fileStates.get(detail.fileId);
        if (fs && fs.status !== 'complete') {
          fs.bytes = detail.bytes;
          fs.status = 'transferring';
        }
        this.updateProgressUI();
        return;
      }
      case 'file-complete': {
        const file = this.transferFiles.find((f) => f.id === detail.fileId);
        const fs = this.fileStates.get(detail.fileId);
        if (fs) { fs.status = 'complete'; fs.bytes = file ? file.size : 0; }
        this.updateProgressUI();
        return;
      }
      case 'paused':
        this.phase = 'paused';
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      case 'resumed':
        this.phase = 'transfer';
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      case 'complete':
        this.phase = 'complete';
        for (const f of this.transferFiles) this.fileStates.set(f.id, { status: 'complete', bytes: f.size });
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      case 'peer-declined':
        this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.guestDeclinedNotice', isError: false });
        return;
      case 'peer-ended':
        this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.peerEnded', isError: false });
        return;
      case 'peer-aborted':
        this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: 'app.peerAborted', vars: { code: detail.code || 'unknown' }, isError: true });
        return;
      case 'fatal':
        this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: 'app.fatalBody', vars: { code: detail.code || 'unknown' }, isError: true });
        return;
      default:
        return;
    }
  }

  async endTransfer() {
    if (!this.session || this.phase === 'ended') return;
    if (!window.confirm(t('app.confirmEnd'))) return;
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.leftSession', isError: false, notify: true });
  }

  finishTerminal({ titleKey, bodyKey, vars = {}, isError = false, notify = false }) {
    const session = this.session;
    this.session = null;
    this.sessionTicket = null;
    this.clearReconnectTimer();
    this.clearRoomRetry();
    this.clearLinkTimer();
    this.roomAttempt += 1;
    if (session) {
      if (notify) {
        // Send the authenticated bye frame, then close. No further UI depends on it.
        void session.end().catch(() => {});
      } else {
        session.dispose();
      }
    }
    this.dropRelay();
    this.transportOnline = false;
    this.peerOnline = false;
    this.phase = 'ended';
    this.terminal = { titleKey, bodyKey, vars, isError };
    this.notice = null;
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  // ----------------------------------------------------------------- rendering

  updateStatus() {
    let state = null;
    let text = '';
    switch (this.phase) {
      case 'idle': state = null; break;
      case 'preparing': state = 'connecting'; text = t('app.connecting'); break;
      case 'waiting': state = 'waiting'; text = t('status.waiting'); break;
      case 'pending': state = 'verifying'; text = t('status.verifying'); break;
      case 'connecting': state = 'connecting'; text = t('app.connecting'); break;
      case 'transfer':
        if (this.transportOnline) { state = 'online'; text = t('status.transferring'); }
        else { state = 'offline'; text = t('app.reconnecting'); }
        break;
      case 'paused': state = 'paused'; text = t('status.paused'); break;
      case 'complete': state = 'complete'; text = t('status.complete'); break;
      case 'ended':
        if (this.terminal?.isError) { state = 'error'; text = t('status.error'); }
        else state = null;
        break;
      default: state = null;
    }
    if (this.session && !this.transportOnline && this.phase !== 'ended') {
      state = 'offline'; text = t('app.reconnecting');
    }
    setNetStatus(state, text);
  }

  updateBg() {
    let mode = 'idle';
    let peers = 0;
    let progress = 0;
    switch (this.phase) {
      case 'preparing': mode = 'waiting'; peers = 0; break;
      case 'waiting': mode = 'waiting'; peers = 1; break;
      case 'pending': mode = 'verifying'; peers = 1; break;
      case 'connecting': mode = 'connecting'; peers = 2; break;
      case 'transfer': mode = 'transferring'; peers = 2; progress = percent(this.progress.totalBytes, this.progress.totalSize); break;
      case 'paused': mode = 'paused'; peers = 2; progress = percent(this.progress.totalBytes, this.progress.totalSize); break;
      case 'complete': mode = 'complete'; peers = 2; progress = 1; break;
      case 'ended': mode = this.terminal?.isError ? 'error' : 'idle'; progress = 0; break;
      default: mode = 'idle';
    }
    if (this.phase === 'connecting' && this.session && this.transportOnline) {
      mode = 'connecting';
    }
    this.bg.set({ mode, peers, progress, activity: this.phase === 'transfer' ? 0.55 : 0.12 });
  }

  head(titleKey, subtitleKey) {
    return el('div', { class: 'stage-head' },
      el('div', {},
        el('p', { class: 'eyebrow', text: 'P2PFT / SECURE TRANSFER' }),
        el('h1', { text: t(titleKey) }),
        el('p', { class: 'lead-sm', text: t(subtitleKey) }),
      ),
    );
  }

  screen(...children) {
    clear(this.root);
    const section = el('section', { class: 'glass stage' }, ...children);
    this.root.append(section);
    return section;
  }

  calloutBox(text, kind = 'info') {
    return el('div', { class: `callout callout-${kind}`, role: kind === 'danger' ? 'alert' : 'status' }, text);
  }

  metaLabel(id) {
    const key = `meta.${id}`;
    const value = t(key);
    return value === key ? t('meta.generic') : value;
  }

  render() {
    if (this.destroyed) return;
    switch (this.phase) {
      case 'idle': this.renderIdle(); break;
      case 'preparing': this.renderPreparing(); break;
      case 'waiting': this.renderWaiting(); break;
      case 'pending': this.renderPending(); break;
      case 'connecting':
      case 'transfer':
      case 'paused':
      case 'complete': this.renderSession(); break;
      case 'ended': this.renderTerminal(); break;
      default: this.renderIdle();
    }
    this.updateStatus();
  }

  renderPreparing() {
    const children = [this.head('app.titleHost', 'app.subtitleHost')];
    if (this.notice) children.push(this.calloutBox(t(this.notice.key), 'warn'));
    children.push(el('div', { class: 'state-card' },
      el('div', { class: 'spinner', 'aria-hidden': 'true' }),
      el('h2', { text: t('app.preparingTitle') }),
      el('p', { class: 'muted', text: t('app.preparingBody') }),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.cancel'), onclick: () => this.cancelPreparing() }),
      ),
    ));
    this.screen(...children);
  }

  renderWaiting() {
    const children = [this.head('app.titleHost', 'app.subtitleHost')];
    if (this.notice) children.push(this.calloutBox(t(this.notice.key), 'warn'));
    const linkInput = el('input', { id: 'link-input', class: 'link-input', type: 'text', readonly: '', value: this.room?.link || '', 'aria-label': t('app.linkTitle') });
    const copyBtn = el('button', { type: 'button', class: 'btn btn-primary', text: t('app.copyLink'), onclick: () => this.copyLink(linkInput, copyBtn) });
    children.push(el('div', { class: 'link-panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', { text: t('app.linkTitle') }), el('p', { class: 'muted', text: t('app.linkHint') })),
        el('span', { class: 'expiry', 'data-link-expiry': '' }),
      ),
      el('div', { class: 'link-row' }, linkInput, copyBtn),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.newLink'), onclick: () => this.newLink() }),
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.editFiles'), onclick: () => this.editFiles() }),
      ),
    ));
    const waiting = el('div', { class: 'waiting-line' }, el('span', { class: 'pulse-dot', 'aria-hidden': 'true' }), el('span', { text: t('app.waitingBody') }));
    children.push(waiting);
    children.push(...this.renderFileEditor(true));
    this.screen(...children);
    this.updateLinkExpiry();
  }

  renderIdle() {
    this.screen(
      this.head('app.titleHost', 'app.subtitleHost'),
      ...this.renderFileEditor(false),
    );
  }

  renderFileEditor(compact) {
    const children = [];
    const input = el('input', { type: 'file', multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
    input.addEventListener('change', () => {
      this.addFiles(input.files);
      input.value = '';
    });
    const chooseBtn = el('button', { type: 'button', class: 'btn btn-primary', text: t('app.chooseFiles') });
    const dropzone = el('div', {
      class: `dropzone${compact ? ' dropzone-compact' : ''}`, role: 'button', tabindex: '0',
      'aria-label': t('app.chooseFiles'),
    },
      el('div', { class: 'drop-icon', 'aria-hidden': 'true' }, '⇪'),
      el('div', { class: 'drop-copy' },
        el('strong', { text: t(compact ? 'app.addFilesHint' : 'app.startTitle') }),
        !compact ? el('span', { text: t('app.startBody') }) : null,
      ),
      chooseBtn,
      input,
    );
    dropzone.addEventListener('click', (ev) => {
      if (ev.target === input) return;
      input.click();
    });
    dropzone.addEventListener('keydown', (ev) => {
      if (ev.target !== dropzone) return;
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); input.click(); }
    });
    dropzone.addEventListener('dragover', (ev) => { ev.preventDefault(); dropzone.classList.add('is-drag'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
    dropzone.addEventListener('drop', (ev) => {
      ev.preventDefault();
      dropzone.classList.remove('is-drag');
      this.addFiles(ev.dataTransfer?.files);
    });
    children.push(dropzone);
    if (!compact) children.push(el('p', { class: 'hint', text: t('app.dropHint') }));

    const toolbar = el('div', { class: 'file-toolbar' },
      el('div', { class: 'field-inline' },
        el('label', { for: 'global-policy', text: t('app.globalPolicy') }),
        el('select', { id: 'global-policy', class: 'select', onchange: (ev) => { this.globalMode = ev.target.value === 'keep' ? 'keep' : 'strip'; } },
          el('option', { value: 'strip', text: t('app.policyStrip'), selected: this.globalMode === 'strip' }),
          el('option', { value: 'keep', text: t('app.policyKeep'), selected: this.globalMode === 'keep' }),
        ),
      ),
      el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.applyAll'), disabled: !this.files.length, onclick: () => this.applyGlobalMode() }),
    );
    if (this.allReady() && !this.autoCreate) {
      toolbar.append(el('button', { type: 'button', class: 'btn btn-small btn-primary', text: t('app.createLink'), onclick: () => { this.autoCreate = true; this.notice = null; this.createRoom(); } }));
    }
    children.push(toolbar);
    children.push(el('h2', { class: 'section-label', text: t('app.metadataTitle') }));
    if (!this.files.length) {
      children.push(el('p', { class: 'empty muted', text: t('app.noFiles') }));
      return children;
    }
    const list = el('ul', { class: 'file-list' });
    for (const entry of this.files) list.append(this.renderFileRow(entry, compact));
    children.push(list);
    return children;
  }

  renderFileRow(entry, compact) {
    const result = entry.result;
    const displayName = result?.name || sanitizeFilename(entry.file.name);
    const ext = displayName.includes('.') ? displayName.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
    const row = el('li', { class: 'file-row', dataset: { fileKey: entry.key } });
    const info = el('div', { class: 'file-info' },
      el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
      el('div', { class: 'file-name-wrap' },
        el('strong', { class: 'file-name', title: displayName, text: displayName }),
        el('span', { class: 'file-sub', text: formatBytes(entry.file.size, getLocale()) }),
      ),
    );
    const actions = el('div', { class: 'file-actions' },
      el('select', {
        class: 'select select-small', 'aria-label': t('app.metadataTitle'),
        onchange: (ev) => this.setFileMode(entry, ev.target.value),
      },
        el('option', { value: 'strip', text: t('app.policyStrip'), selected: entry.mode === 'strip' }),
        el('option', { value: 'keep', text: t('app.policyKeep'), selected: entry.mode === 'keep' }),
        el('option', { value: 'custom', text: t('app.policyCustom'), selected: entry.mode === 'custom' }),
      ),
      el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.remove'), onclick: () => this.removeFile(entry.key) }),
    );
    const top = el('div', { class: 'file-top' }, info, actions);
    row.append(top);
    if (entry.mode === 'custom') {
      const cats = el('div', { class: 'cat-grid' },
        el('span', { class: 'cat-hint', text: t('app.policyCustomHint') }),
        ...CATEGORIES.map((cat) => el('label', { class: 'check' },
          el('input', { type: 'checkbox', checked: Boolean(entry.strip[cat]), onchange: (ev) => this.toggleCategory(entry, cat, ev.target.checked) }),
          el('span', { text: t(`app.cat.${cat}`) }),
        )),
      );
      row.append(cats);
    }
    if (entry.status === 'analyzing') {
      row.append(el('p', { class: 'file-status muted' }, el('span', { class: 'spinner spinner-small', 'aria-hidden': 'true' }), ` ${t('app.fileAnalyzing')}`));
    } else if (entry.status === 'error') {
      row.append(el('div', { class: 'callout callout-danger' },
        el('strong', { text: t('app.fileErrorTitle') }),
        el('p', { text: errorText(entry.error) }),
        el('p', { class: 'muted', text: t('app.fileErrorHint') }),
      ));
    } else if (entry.status === 'unack') {
      const why = result?.notes?.includes('tooLarge') ? 'app.fileTooLarge' : 'app.fileUnsupported';
      const cb = el('input', { type: 'checkbox', checked: Boolean(entry.ack), onchange: (ev) => this.acknowledge(entry, ev.target.checked) });
      row.append(el('div', { class: 'callout callout-warn' },
        el('p', { text: t(why) }),
        el('label', { class: 'check' }, cb, el('span', { text: t('app.fileAckUnsupported') })),
      ));
    } else if (entry.status === 'ready' && result) {
      const unchanged = entry.mode === 'keep' || !result.inspected;
      row.append(el('p', { class: 'file-status ok', text: unchanged ? t('app.fileKept') : t('app.fileSanitized') }));
      if (result.entries?.length || !result.inspected || result.notes?.some((n) => ['malformedKept', 'extensionMismatch', 'readFailedKept'].includes(n))) {
        row.append(this.renderReport(entry, result));
      } else if (result.inspected) {
        row.append(el('p', { class: 'file-status muted', text: t('app.noFindings') }));
      }
    }
    return row;
  }

  renderReport(entry, result) {
    const details = el('details', { class: 'report' }, el('summary', { text: t('app.findings') }));
    if (result.entries?.length) {
      const list = el('ul', { class: 'report-list' });
      for (const item of result.entries) {
        list.append(el('li', {},
          el('span', { class: 'report-label', text: this.metaLabel(item.id) }),
          item.count > 1 ? el('span', { class: 'report-count', text: `×${item.count}` }) : null,
          el('span', { class: `chip ${item.removed ? 'chip-removed' : 'chip-kept'}`, text: item.removed ? t('app.removed') : t('app.preserved') }),
        ));
      }
      details.append(list);
    }
    const notes = (result.notes || []).map((code) => {
      const key = `app.note.${code}`;
      const text = t(key);
      return text === key ? null : el('p', { class: 'note', text });
    }).filter(Boolean);
    if (notes.length) details.append(el('div', { class: 'report-notes' }, ...notes));
    return details;
  }

  renderPending() {
    const children = [this.head('app.titleHost', 'app.subtitleHost')];
    if (this.notice) children.push(this.calloutBox(t(this.notice.key), 'warn'));
    const sas = this.sas;
    const card = el('div', { class: 'verify-card' });
    if (this.pendingAccepted) {
      card.append(el('h2', { text: t('app.verifyingTitle') }), el('p', { class: 'muted', text: t('app.verifyingHostBody') }));
    } else {
      card.append(el('h2', { text: t('app.requestTitle') }), el('p', { class: 'muted', text: t('app.requestBody') }));
    }
    if (sas) card.append(this.sasBlock(sas));
    if (!this.pendingAccepted) {
      card.append(el('div', { class: 'actions actions-center' },
        el('button', { type: 'button', class: 'btn btn-primary', text: t('app.acceptGuest'), onclick: () => this.acceptPending() }),
        el('button', { type: 'button', class: 'btn btn-danger', text: t('app.reject'), onclick: () => this.rejectPending() }),
      ));
    } else {
      card.append(el('div', { class: 'spinner', 'aria-hidden': 'true' }));
    }
    children.push(card);
    const summary = el('div', { class: 'summary-card' },
      el('h3', { text: t('app.waitingFiles', { count: this.files.length }) }),
      el('ul', { class: 'plain-list' }, ...this.files.map((f) => el('li', {},
        el('span', { class: 'plain-name', text: f.result?.name || sanitizeFilename(f.file.name) }),
        el('span', { class: 'muted', text: formatBytes(f.result?.size ?? f.file.size, getLocale()) }),
      ))),
    );
    children.push(summary);
    this.screen(...children);
  }

  sasBlock(sas) {
    return el('div', { class: 'sas-panel' },
      el('span', { class: 'sas-label', text: t('app.sasLabel') }),
      el('div', { class: 'sas-symbols', role: 'img', 'aria-label': t('app.sasLabel'), text: sas.symbols.join(' ') }),
      el('div', { class: 'sas-digits', text: `${sas.digits.slice(0, 3)} ${sas.digits.slice(3)}` }),
      el('p', { class: 'sas-hint', text: t('app.sasHint') }),
    );
  }

  sasCompact(sas) {
    if (!sas) return null;
    return el('div', { class: 'sas-compact' },
      el('span', { class: 'sas-label', text: t('app.sasShort') }),
      el('span', { class: 'sas-mini-symbols', 'aria-hidden': 'true', text: sas.symbols.join(' ') }),
      el('span', { class: 'sas-mini-digits', text: `${sas.digits.slice(0, 3)} ${sas.digits.slice(3)}` }),
    );
  }

  renderSession() {
    const totalSize = this.totalSize();
    const children = [this.head('app.transferTitle', 'app.transferHostSubtitle')];
    if (this.notice) children.push(this.calloutBox(t(this.notice.key), 'warn'));
    if (!this.transportOnline) {
      children.push(this.calloutBox(this.phase === 'paused' ? t('app.directOffline') : t('app.connectionInterrupted'), 'warn'));
    } else if (this.session && !this.wsOnline) {
      children.push(this.calloutBox(t('app.signalingInterrupted'), 'info'));
    }
    if (this.phase === 'complete') {
      children.push(el('div', { class: 'complete-card' },
        el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: '✓' }),
        el('h2', { text: t('app.completeHostTitle') }),
        el('p', { class: 'muted', text: t('app.completeHostBody') }),
        el('div', { class: 'actions actions-center' },
          el('a', { class: 'btn btn-primary', href: '/send', text: t('app.newTransfer') }),
          el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
        ),
      ));
    } else if (this.phase === 'paused') {
      children.push(el('div', { class: 'callout callout-warn' },
        el('strong', { text: t('app.pausedTitle') }),
        el('p', { text: t('app.pausedHost') }),
      ));
    } else if (this.phase === 'connecting') {
      children.push(el('div', { class: 'callout callout-info', text: this.transportOnline ? t('app.waitingManifest') : t('app.connecting') }));
    }
    children.push(el('div', { class: 'transfer-toolbar' },
      this.sasCompact(this.sas),
      el('div', { class: 'field-inline' },
        el('label', { for: 'padding-mode', text: t('app.padModeLabel') }),
        el('select', {
          id: 'padding-mode', class: 'select select-small', disabled: this.phase !== 'connecting',
          onchange: (ev) => { if (this.session && this.phase === 'connecting') this.session.paddingMode = ev.target.value; },
        },
          el('option', { value: 'balanced', text: t('app.pad.balanced'), selected: this.paddingMode === 'balanced' }),
          el('option', { value: 'strong', text: t('app.pad.strong'), selected: this.paddingMode === 'strong' }),
          el('option', { value: 'off', text: t('app.pad.off'), selected: this.paddingMode === 'off' }),
        ),
      ),
    ));
    children.push(el('div', { class: 'progress-panel' },
      el('div', { class: 'progress-head' },
        el('span', { id: 'host-progress-file', class: 'progress-file' }),
        el('span', { id: 'host-progress-text', class: 'progress-text' }),
      ),
      el('progress', { id: 'host-progress', class: 'progress', max: '1', step: 'any', value: '0', 'aria-label': t('app.progressLabel') }),
    ));
    const list = el('ul', { class: 'file-list transfer-list' });
    for (const f of this.transferFiles) {
      const ext = f.name.includes('.') ? f.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
      const fs = this.fileStates.get(f.id);
      list.append(el('li', { class: `file-row transfer-row${fs?.status === 'complete' ? ' is-complete' : ''}`, dataset: { transferId: f.id } },
        el('div', { class: 'file-info' },
          el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
          el('div', { class: 'file-name-wrap' },
            el('strong', { class: 'file-name', text: f.name }),
            el('span', { class: 'file-sub', text: formatBytes(f.size, getLocale()) }),
          ),
        ),
        el('span', { class: `file-state state-${fs?.status || 'queued'}`, 'data-file-state': f.id }),
      ));
    }
    children.push(list);
    if (this.phase !== 'complete') {
      const canPause = this.phase === 'transfer' && this.transportOnline && totalSize >= 0;
      children.push(el('div', { class: 'actions controls-row' },
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.pause'), disabled: !canPause, onclick: () => { if (this.session && this.session.pause()) this.updateStatus(); } }),
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.resume'), disabled: !(this.phase === 'paused' && this.transportOnline), onclick: () => { if (this.session && !this.session.resume()) this.render(); } }),
        el('button', { type: 'button', class: 'btn btn-danger', text: t('app.endTransfer'), onclick: () => { void this.endTransfer(); } }),
      ));
      children.push(el('p', { class: 'hint', text: t('app.stayOpen') }));
    }
    this.screen(...children);
    this.updateProgressUI();
  }

  fileStateLabel(status) {
    switch (status) {
      case 'complete': return t('app.fileVerified');
      case 'transferring': return t('app.fileTransferring');
      default: return t('app.fileQueued');
    }
  }

  updateProgressUI() {
    if (!this.session && this.phase !== 'complete') return;
    const totalSize = this.totalSize();
    let totalBytes = this.progress.totalBytes || 0;
    if (this.phase === 'complete') totalBytes = totalSize;
    // During structural renders before the first progress event, derive from states.
    if (!totalBytes && this.phase === 'transfer') {
      totalBytes = 0;
      for (const f of this.transferFiles) {
        const fs = this.fileStates.get(f.id);
        totalBytes += fs?.status === 'complete' ? f.size : fs?.bytes || 0;
      }
    }
    const ratio = totalSize > 0 ? percent(totalBytes, totalSize) : (this.phase === 'complete' ? 1 : 0);
    const bar = this.root.querySelector('#host-progress');
    if (bar) bar.value = ratio;
    const text = this.root.querySelector('#host-progress-text');
    if (text) text.textContent = t('app.progressTotal', { done: formatBytes(totalBytes, getLocale()), total: formatBytes(totalSize, getLocale()) });
    const fileLabel = this.root.querySelector('#host-progress-file');
    if (fileLabel) {
      const cur = this.transferFiles.find((f) => f.id === this.progress.fileId) || this.transferFiles.find((f) => this.fileStates.get(f.id)?.status !== 'complete');
      if (this.phase === 'complete') fileLabel.textContent = t('app.completeHostTitle');
      else if (cur) fileLabel.textContent = this.progress.fileId === cur.id && this.progress.size
        ? t('app.progressFile', { file: cur.name, done: formatBytes(this.progress.bytes, getLocale()), total: formatBytes(cur.size, getLocale()) })
        : cur.name;
      else fileLabel.textContent = '';
    }
    for (const f of this.transferFiles) {
      const fs = this.fileStates.get(f.id);
      const node = this.root.querySelector(`[data-file-state="${f.id}"]`);
      if (node) {
        node.textContent = this.fileStateLabel(fs?.status || 'queued');
        node.className = `file-state state-${fs?.status || (this.phase === 'complete' ? 'complete' : 'queued')}`;
      }
      const row = this.root.querySelector(`[data-transfer-id="${f.id}"]`);
      if (row) row.classList.toggle('is-complete', fs?.status === 'complete');
    }
    if (this.phase === 'transfer' || this.phase === 'complete' || this.phase === 'paused') {
      this.bg.set({ mode: this.phase === 'paused' ? 'paused' : this.phase === 'complete' ? 'complete' : 'transferring', progress: this.phase === 'complete' ? 1 : ratio, peers: 2 });
    }
  }

  renderTerminal() {
    const term = this.terminal || { titleKey: 'app.endedTitle', bodyKey: 'app.endedBody', vars: {}, isError: false };
    const children = [this.head(term.titleKey, 'app.endedBody')];
    const card = el('div', { class: `complete-card${term.isError ? ' is-error' : ''}` },
      el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: term.isError ? '!' : '■' }),
      el('p', { class: 'terminal-body', text: t(term.bodyKey, term.vars) }),
      el('div', { class: 'actions actions-center' },
        el('a', { class: 'btn btn-primary', href: '/send', text: t('app.newTransfer') }),
        el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
      ),
    );
    children.push(card);
    this.screen(...children);
  }

  copyLink(input, button) {
    const value = this.room?.link || input.value;
    const done = (ok) => {
      button.textContent = ok ? t('app.copied') : t('app.copyFailed');
      setTimeout(() => { if (button.isConnected) button.textContent = t('app.copyLink'); }, 1800);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(() => done(true), () => {
        input.focus(); input.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        done(ok);
      });
    } else {
      input.focus(); input.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      done(ok);
    }
  }
}
