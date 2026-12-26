// Guest controller: parses the link fragment locally, joins with an ephemeral
// key, waits for host approval, then receives and verifies encrypted files.
import { el, clear } from './dom.js';
import { t, getLocale } from '../i18n/index.js';
import { formatBytes, percent } from './format.js';
import { setNetStatus, setWindowTitle, downloadBlob, setOverallProgress } from './chrome.js';
import { SpeedMeter, summarizeFiles } from './metrics.js';
import { RelaySocket } from '../net/signaling.js';
import { generateIdentity, deriveConnection } from '../core/crypto.js';
import { b64uDecode, b64uEncode } from '../core/encoding.js';
import { SecureSession } from '../protocol/session.js';

const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
const CLOSED_BODY = {
  unavailable: 'app.unavailable',
  rejected: 'app.rejected',
  host_left: 'app.hostEnded',
  removed: 'app.removedByHost',
  expired: 'app.unavailable',
  pending_timeout: 'app.unavailable',
  rate_limited: 'app.rateLimited',
  busy: 'app.busy',
  room_full: 'app.roomFull',
  bad_message: 'app.unavailable',
};

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

export class GuestController {
  constructor(root, config, bg) {
    this.root = root;
    this.config = config;
    this.bg = bg;

    this.phase = 'boot';
    this.terminal = null;
    this.hostGone = false;
    this.roomId = null;
    this.identity = null;
    this.connection = null;
    this.sas = null;

    this.relay = null;
    this.connGen = 0;
    this.wsOnline = false;
    this.peerOnline = false;
    this.sessionTicket = null;
    this.reconnectTimer = null;
    this.reconnectDelay = 500;

    this.session = null;
    this.manifest = null;
    this.fileStates = new Map();
    this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: 0 };
    this.transportOnline = false;
    this.speed = new SpeedMeter();
    this.destroyed = false;

    this.render();
    this.updateBg();
    this.updateStatus();
    void this.boot();
  }

  shouldGuardExit() {
    return !this.destroyed && !['boot', 'joining', 'ended'].includes(this.phase);
  }

  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearReconnectTimer();
    if (this.session) { this.session.dispose(); this.session = null; }
    this.dropRelay();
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

  // --------------------------------------------------------------------- boot

  async boot() {
    let roomId = null;
    let hostPub = null;
    try {
      const m = /^\/t\/([^/]+)$/.exec(location.pathname);
      roomId = m ? m[1] : null;
      const params = new URLSearchParams(location.hash.replace(/^#/, ''));
      const keyText = params.get('k');
      try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
      if (!roomId || !ROOM_RE.test(roomId)) {
        this.invalid('app.invalidLink.room');
        return;
      }
      const roomBytes = b64uDecode(roomId);
      if (!roomBytes || roomBytes.length !== 16) {
        this.invalid('app.invalidLink.room');
        return;
      }
      hostPub = keyText ? b64uDecode(keyText) : null;
      if (!hostPub || hostPub.length !== 65 || hostPub[0] !== 0x04) {
        this.invalid('app.invalidLink.key');
        return;
      }
    } catch {
      this.invalid('app.invalidLink.key');
      return;
    }
    if (!globalThis.crypto || !globalThis.crypto.subtle) {
      this.invalid('app.invalidLink.crypto');
      return;
    }
    this.roomId = roomId;
    this.phase = 'joining';
    this.render();
    this.updateBg();
    this.updateStatus();

    try {
      this.identity = await generateIdentity();
      this.connection = await deriveConnection({
        privateKey: this.identity.privateKey, hostPubRaw: hostPub, guestPubRaw: this.identity.publicKeyRaw, roomId, role: 'g',
      });
      this.sas = this.connection.sas;
    } catch {
      if (!this.destroyed) this.invalid('app.invalidLink.key');
      return;
    }
    if (this.destroyed) return;
    this.openRelay('join');
  }

  invalid(reasonKey) {
    this.phase = 'ended';
    this.terminal = { titleKey: 'app.invalidLinkTitle', bodyKey: reasonKey, vars: {}, isError: false };
    this.render();
    this.updateBg();
    this.updateStatus();
    this.updateProgressUI();
  }

  // ------------------------------------------------------------------- relay

  openRelay(purpose) {
    const gen = ++this.connGen;
    const relay = new RelaySocket({
      onOpen: () => {
        if (gen !== this.connGen) return;
        this.wsOnline = true;
        if (purpose === 'join' && this.identity) {
          relay.send({ type: 'join', v: 2, room: this.roomId, pub: b64uEncode(this.identity.publicKeyRaw) });
        } else if (purpose === 'resume' && this.sessionTicket) {
          relay.send({ type: 'resume', ticket: this.sessionTicket });
        }
        this.updateStatus();
      },
      onMessage: (msg) => {
        if (gen !== this.connGen) return;
        this.handleRelayMessage(msg);
      },
      onClose: () => {
        if (gen !== this.connGen) return;
        this.wsOnline = false;
        this.handleRelayClose();
      },
    });
    this.relay = relay;
    relay.connect();
  }

  handleRelayMessage(msg) {
    if (this.terminal) return;
    if (!this.session) {
      switch (msg.type) {
        case 'waiting':
          if (this.phase === 'joining') {
            this.phase = 'waiting';
            this.render();
            this.updateBg();
            this.updateStatus();
          }
          return;
        case 'accepted':
          if (this.phase === 'waiting') this.handleAccepted(msg);
          return;
        case 'closed': {
          const key = CLOSED_BODY[msg.reason] || 'app.unavailable';
          const tooMany = msg.reason === 'rate_limited' || msg.reason === 'busy' || msg.reason === 'room_full';
          this.finishTerminal({ titleKey: tooMany ? 'app.couldNotJoinTitle' : 'app.endedTitle', bodyKey: key, vars: { max: this.config.maxClients }, isError: tooMany });
          return;
        }
        default:
          return;
      }
    }
    switch (msg.type) {
      case 'signal':
        if (typeof msg.data !== 'string') return;
        try {
          this.session.handleSignal(JSON.parse(msg.data));
        } catch { /* untrusted signaling: ignore malformed frames */ }
        return;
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
      case 'closed':
        this.handleSessionClosed(msg.reason);
        return;
      default:
        return;
    }
  }

  handleRelayClose() {
    if (this.destroyed || this.terminal || this.hostGone) return;
    this.clearReconnectTimer();
    if (this.session) {
      this.peerOnline = false;
      this.session.noteSignal(false, false);
      this.scheduleSessionReconnect();
      this.updateStatus();
      return;
    }
    if (this.phase === 'joining' || this.phase === 'waiting') {
      this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.connectionLostGuest', vars: {}, isError: false });
    }
  }

  scheduleSessionReconnect() {
    if (this.destroyed || !this.session || !this.sessionTicket || this.reconnectTimer || this.hostGone) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || !this.session || !this.sessionTicket || this.hostGone) return;
      this.dropRelay();
      this.openRelay('resume');
    }, delay);
  }

  handleSessionClosed(reason) {
    if (!this.session || this.terminal) return;
    if (reason === 'host_left' || reason === 'removed') {
      this.handleHostGone(reason);
      return;
    }
    if (reason === 'expired' || reason === 'invalid_ticket' || reason === 'rejected' || reason === 'unavailable') {
      this.handleHostGone(reason);
      return;
    }
    this.dropRelay();
    this.scheduleSessionReconnect();
    this.updateStatus();
  }

  handleHostGone(reason) {
    const session = this.session;
    this.hostGone = true;
    this.clearReconnectTimer();
    this.dropRelay();
    this.peerOnline = false;
    this.wsOnline = false;
    if (session) session.noteSignal(false, false);
    if (this.phase === 'complete') {
      // Verified downloads stay available; only signaling is gone.
      this.updateStatus();
      this.updateBg();
      this.render();
      return;
    }
    const bodyKey = reason === 'removed' ? 'app.removedByHost' : 'app.hostEnded';
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey, vars: {}, isError: false });
  }

  handleAccepted(msg) {
    if (typeof msg.ticket !== 'string' || msg.ticket.length === 0 || msg.ticket.length > 512) {
      this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.unavailable', vars: {}, isError: false });
      return;
    }
    let session;
    try {
      session = new SecureSession({
        role: 'g', connection: this.connection, iceServers: this.config.iceServers,
        sendSignal: (data) => this.sendSignal(data),
        onEvent: (type, detail) => this.onSessionEvent(type, detail),
      });
    } catch {
      this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: 'app.invalidLink.crypto', vars: {}, isError: true });
      return;
    }
    this.session = session;
    this.sessionTicket = msg.ticket;
    this.transportOnline = false;
    this.peerOnline = true;
    this.reconnectDelay = 500;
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

  // ------------------------------------------------------------ session events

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
      case 'manifest':
        this.manifest = detail.manifest;
        this.fileStates = new Map();
        for (const f of this.manifest.files) this.fileStates.set(f.id, { status: 'queued', bytes: 0, blob: null });
        this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: this.manifest.files.reduce((s, f) => s + f.size, 0) };
        this.phase = 'manifest';
        this.render();
        this.updateBg();
        this.updateStatus();
        this.updateProgressUI();
        return;
      case 'progress':
        this.progress = detail;
        {
          const fs = this.fileStates.get(detail.fileId);
          if (fs && fs.status !== 'ready') { fs.bytes = detail.bytes; fs.status = 'receiving'; }
        }
        this.speed.sample(detail.totalBytes || 0, nowMs());
        if (this.phase === 'paused') { this.phase = 'transfer'; this.render(); this.updateStatus(); }
        this.updateProgressUI();
        return;
      case 'file-ready': {
        const f = this.manifest?.files.find((x) => x.id === detail.fileId);
        this.fileStates.set(detail.fileId, { status: 'ready', bytes: f ? f.size : 0, blob: detail.blob, name: detail.name });
        this.render();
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
        if (this.phase === 'paused') this.phase = 'transfer';
        this.render();
        this.updateBg();
        this.updateStatus();
        return;
      case 'complete':
        this.phase = 'complete';
        this.updateBg();
        this.updateStatus();
        this.render();
        return;
      case 'peer-ended':
        this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.peerEnded', vars: {}, isError: false });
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

  acceptManifest() {
    if (!this.session || this.phase !== 'manifest') return;
    if (!this.session.acceptManifest()) return;
    this.phase = 'transfer';
    this.render();
    this.updateBg();
    this.updateStatus();
  }

  async declineFiles() {
    if (!this.session || this.phase !== 'manifest') return;
    const session = this.session;
    this.session = null;
    this.sessionTicket = null;
    await session.declineManifest();
    this.phase = 'ended';
    this.terminal = { titleKey: 'app.endedTitle', bodyKey: 'app.declinedLocal', vars: {}, isError: false };
    this.dropRelay();
    this.render();
    this.updateBg();
    this.updateStatus();
    this.updateProgressUI();
  }

  async leave() {
    if (this.terminal || this.phase === 'ended') return;
    if (!this.session) {
      this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.leftSession', vars: {}, isError: false });
      return;
    }
    if (!window.confirm(t('app.confirmLeave'))) return;
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.leftSession', vars: {}, isError: false, notify: true });
  }

  finishTerminal({ titleKey, bodyKey, vars = {}, isError = false, notify = false }) {
    const session = this.session;
    this.session = null;
    this.sessionTicket = null;
    this.clearReconnectTimer();
    if (session) {
      if (notify) void session.end().catch(() => {});
      else session.dispose();
    }
    this.dropRelay();
    this.transportOnline = false;
    this.peerOnline = false;
    this.phase = 'ended';
    this.terminal = { titleKey, bodyKey, vars, isError };
    this.render();
    this.updateBg();
    this.updateStatus();
    this.updateProgressUI();
  }

  saveFile(fileId) {
    const f = this.manifest?.files.find((x) => x.id === fileId);
    const fs = this.fileStates.get(fileId);
    if (!f || !fs?.blob) return;
    downloadBlob(fs.blob, f.name);
  }

  saveAll() {
    if (!this.manifest) return;
    for (const f of this.manifest.files) {
      const fs = this.fileStates.get(f.id);
      if (fs?.blob) downloadBlob(fs.blob, f.name);
    }
  }

  // ----------------------------------------------------------------- rendering

  updateStatus() {
    let state = null;
    let text = '';
    switch (this.phase) {
      case 'boot': state = null; break;
      case 'joining': state = 'connecting'; text = t('app.connecting'); break;
      case 'waiting': state = 'waiting'; text = t('status.waitingHost'); break;
      case 'connecting': state = 'connecting'; text = t('app.connecting'); break;
      case 'manifest': state = 'verifying'; text = t('status.manifest'); break;
      case 'transfer':
        if (this.transportOnline) { state = 'online'; text = t('status.transferring'); }
        else { state = 'offline'; text = t('app.reconnecting'); }
        break;
      case 'paused': state = 'paused'; text = t('status.paused'); break;
      case 'complete': state = 'complete'; text = t('status.complete'); break;
      case 'ended':
        if (this.terminal?.isError) { state = 'error'; text = t('status.error'); }
        break;
      default: state = null;
    }
    if (this.session && !this.transportOnline && this.phase !== 'ended' && this.phase !== 'complete') {
      state = 'offline'; text = t('app.reconnecting');
    }
    setNetStatus(state, text);
  }

  updateBg() {
    const files = this.manifest?.files || [];
    const summary = summarizeFiles(files);
    let mode = 'idle';
    let clients = 0;
    let progress = 0;
    switch (this.phase) {
      case 'joining': mode = 'joining'; clients = 1; break;
      case 'waiting': mode = 'waiting'; clients = 1; break;
      case 'connecting': mode = 'connecting'; clients = 1; break;
      case 'manifest': mode = 'verifying'; clients = 1; break;
      case 'transfer': mode = 'transferring'; clients = 1; progress = this.progressRatio(); break;
      case 'paused': mode = 'paused'; clients = 1; progress = this.progressRatio(); break;
      case 'complete': mode = 'complete'; clients = 1; progress = 1; break;
      case 'ended': mode = this.terminal?.isError ? 'error' : 'idle'; clients = 0; break;
      default: mode = 'idle';
    }
    if (mode !== 'transferring' && mode !== 'connecting') this.speed.reset();
    this.bg.set({
      mode,
      progress,
      files: summary.count,
      bytes: summary.totalBytes,
      typeMix: summary.typeMix,
      clients,
      speed: this.speed.rate,
    });
  }

  progressRatio() {
    const total = this.manifest?.files.reduce((sum, f) => sum + f.size, 0) || 0;
    if (this.phase === 'complete') return 1;
    const sent = this.progress.totalBytes || 0;
    return total > 0 ? percent(sent, total) : 0;
  }

  updateProgressUI() {
    if (this.destroyed) return;
    if (!this.manifest || this.phase === 'ended' || this.phase === 'joining' || this.phase === 'waiting' || this.phase === 'boot') {
      setOverallProgress({ hidden: true, ratio: 0, text: '' });
    } else {
      const ratio = this.progressRatio();
      setOverallProgress({
        hidden: false,
        ratio,
        text: `${Math.round(ratio * 100)}%`,
        label: t('app.overallProgress'),
      });
    }
    const label = this.root.querySelector('#guest-progress-file');
    if (label) {
      const files = this.manifest?.files || [];
      const cur = files.find((f) => f.id === this.progress.fileId) || files.find((f) => this.fileStates.get(f.id)?.status !== 'ready');
      if (this.phase === 'complete') label.textContent = t('app.completeGuestTitle');
      else if (this.phase === 'connecting' || this.phase === 'manifest') label.textContent = '';
      else if (cur) {
        const fs = this.fileStates.get(cur.id);
        const bytes = this.progress.fileId === cur.id ? this.progress.bytes : fs?.bytes || 0;
        label.textContent = t('app.progressFile', { file: cur.name, done: formatBytes(bytes, getLocale()), total: formatBytes(cur.size, getLocale()) });
      } else label.textContent = '';
    }
    for (const f of this.manifest?.files || []) {
      const fs = this.fileStates.get(f.id);
      const node = this.root.querySelector(`[data-guest-state="${f.id}"]`);
      if (node) {
        node.textContent = this.fileLabel(fs?.status || 'queued');
        node.className = `file-state state-${fs?.status || 'queued'}`;
      }
      const row = this.root.querySelector(`[data-guest-id="${f.id}"]`);
      if (row) row.classList.toggle('is-complete', fs?.status === 'ready');
    }
    this.updateBg();
  }

  fileLabel(status) {
    if (status === 'ready') return t('app.fileVerified');
    if (status === 'receiving') return t('app.fileTransferring');
    return t('app.fileWaiting');
  }

  head(titleKey, subtitleKey) {
    setWindowTitle(t(titleKey));
    return el('div', { class: 'stage-head' },
      el('div', {},
        el('h1', { text: t(titleKey) }),
        el('p', { class: 'lead-sm', text: t(subtitleKey) }),
      ),
    );
  }

  calloutBox(text, kind = 'info') {
    return el('div', { class: `callout callout-${kind}`, role: kind === 'danger' ? 'alert' : 'status' }, text);
  }

  screen(...children) {
    clear(this.root);
    this.root.append(el('div', { class: 'screen' }, ...children));
  }

  render() {
    if (this.destroyed) return;
    switch (this.phase) {
      case 'boot':
        this.screen(el('p', { class: 'muted', text: t('app.loading') }));
        break;
      case 'joining': this.renderJoining(); break;
      case 'waiting': this.renderWaiting(); break;
      case 'connecting':
      case 'transfer':
      case 'paused':
      case 'complete': this.renderSession(); break;
      case 'manifest': this.renderManifest(); break;
      case 'ended': this.renderTerminal(); break;
      default:
        this.screen(el('p', { class: 'muted', text: t('app.loading') }));
    }
    this.updateStatus();
  }

  renderJoining() {
    this.screen(
      this.head('app.titleGuest', 'app.subtitleGuest'),
      el('div', { class: 'xp-panel state-card' },
        el('div', { class: 'spinner', 'aria-hidden': 'true' }),
        el('h2', { text: t('app.joiningTitle') }),
        el('p', { class: 'muted', text: t('app.joiningBody') }),
      ),
    );
  }

  renderWaiting() {
    this.screen(
      this.head('app.titleGuest', 'app.subtitleGuest'),
      el('div', { class: 'xp-panel verify-card' },
        el('h2', { text: t('app.waitingGuestTitle') }),
        el('p', { class: 'muted', text: t('app.waitingGuestBody') }),
        this.sas ? this.sasBlock(this.sas) : null,
        el('div', { class: 'actions actions-center' },
          el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.leave'), onclick: () => { void this.leave(); } }),
        ),
      ),
    );
  }

  renderManifest() {
    const files = this.manifest?.files || [];
    const total = files.reduce((s, f) => s + f.size, 0);
    this.screen(
      this.head('app.titleGuest', 'app.subtitleGuest'),
      el('div', { class: 'xp-panel verify-card' },
        el('div', { class: 'manifest-head' },
          el('div', {},
            el('h2', { text: t('app.manifestTitle') }),
            el('p', { class: 'muted', text: t('app.manifestBody') }),
            el('p', { class: 'manifest-summary', text: t('app.manifestSummary', { count: files.length, size: formatBytes(total, getLocale()) }) }),
          ),
          this.sas ? this.sasCompact(this.sas) : null,
        ),
        el('ul', { class: 'plain-list incoming-list' }, ...files.map((f) => el('li', {},
          el('span', { class: 'plain-name', text: f.name }),
          el('span', { class: 'muted', text: formatBytes(f.size, getLocale()) }),
        ))),
        this.transportOnline ? null : this.calloutBox(t('app.connectionInterrupted'), 'warn'),
        el('div', { class: 'actions actions-center' },
          el('button', { type: 'button', class: 'btn btn-primary', text: t('app.manifestAccept'), onclick: () => this.acceptManifest() }),
          el('button', { type: 'button', class: 'btn btn-deny', text: t('app.manifestDecline'), onclick: () => { void this.declineFiles(); } }),
        ),
      ),
    );
  }

  renderSession() {
    const complete = this.phase === 'complete';
    const children = [this.head('app.transferTitle', 'app.transferGuestSubtitle')];
    if (this.hostGone) {
      children.push(this.calloutBox(t(complete ? 'app.hostEndedComplete' : 'app.hostEnded'), 'warn'));
    }
    if (!this.transportOnline && this.phase !== 'connecting' && !complete) {
      children.push(this.calloutBox(this.phase === 'paused' ? t('app.directOffline') : t('app.connectionInterrupted'), 'warn'));
    } else if (this.session && !this.wsOnline && !this.hostGone) {
      children.push(this.calloutBox(t('app.signalingInterrupted'), 'info'));
    }
    if (complete) {
      children.push(el('div', { class: 'xp-panel complete-card' },
        el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: '✓' }),
        el('h2', { text: t('app.completeGuestTitle') }),
        el('p', { class: 'muted', text: t('app.completeGuestBody') }),
        el('div', { class: 'actions actions-center' },
          el('button', { type: 'button', class: 'btn btn-primary', text: t('app.downloadAll'), onclick: () => this.saveAll() }),
          el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
        ),
      ));
    } else if (this.phase === 'paused') {
      children.push(el('div', { class: 'callout callout-warn' },
        el('strong', { text: t('app.pausedTitle') }),
        el('p', { text: t('app.pausedGuest') }),
      ));
    } else if (this.phase === 'connecting') {
      children.push(el('div', { class: 'callout callout-info', text: this.transportOnline ? t('app.waitingManifestGuest') : t('app.connecting') }));
    }
    const toolbarChildren = [];
    if (this.sas) toolbarChildren.push(this.sasCompact(this.sas));
    toolbarChildren.push(el('span', { id: 'guest-progress-file', class: 'progress-file' }));
    children.push(el('div', { class: 'transfer-toolbar' }, ...toolbarChildren));
    const list = el('ul', { class: 'file-list transfer-list' });
    for (const f of this.manifest?.files || []) {
      const fs = this.fileStates.get(f.id);
      const ext = f.name.includes('.') ? f.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
      const row = el('li', { class: `file-row transfer-row${fs?.status === 'ready' ? ' is-complete' : ''}`, dataset: { guestId: f.id } },
        el('div', { class: 'file-info' },
          el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
          el('div', { class: 'file-name-wrap' },
            el('strong', { class: 'file-name', title: f.name, text: f.name }),
            el('span', { class: 'file-sub', text: formatBytes(f.size, getLocale()) }),
          ),
        ),
        el('div', { class: 'file-row-end' },
          el('span', { class: `file-state state-${fs?.status || 'queued'}`, 'data-guest-state': f.id }),
          fs?.blob ? el('button', { type: 'button', class: 'btn btn-primary btn-small', text: t('app.download'), onclick: () => this.saveFile(f.id) }) : null,
        ),
      );
      list.append(row);
    }
    children.push(list);
    if (!complete) {
      children.push(el('div', { class: 'actions controls-row' },
        el('button', { type: 'button', class: 'btn btn-ghost', text: t('app.leave'), onclick: () => { void this.leave(); } }),
      ));
      children.push(el('p', { class: 'hint', text: t('app.stayOpen') }));
    }
    this.screen(...children);
    this.updateProgressUI();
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

  renderTerminal() {
    const term = this.terminal || { titleKey: 'app.endedTitle', bodyKey: 'app.endedBody', vars: {}, isError: false };
    this.screen(
      this.head(term.titleKey, term.bodyKey),
      el('div', { class: `xp-panel complete-card${term.isError ? ' is-error' : ''}` },
        el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: term.isError ? '!' : '■' }),
        el('p', { class: 'terminal-body', text: t(term.bodyKey, term.vars) }),
        el('div', { class: 'actions actions-center' },
          el('a', { class: 'btn btn-primary', href: '/', text: t('app.backHome') }),
        ),
      ),
    );
  }
}
