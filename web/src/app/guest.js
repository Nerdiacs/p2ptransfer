// Guest controller: parses the link fragment locally, joins with an ephemeral
// key, waits for host approval, then receives and verifies encrypted files.
import { el, clear } from './dom.js';
import { t, getLocale } from '../i18n/index.js';
import { formatBytes, percent } from './format.js';
import { setWindowTitle, fatalReasonKey } from './chrome.js';
import { FileSaver } from './file-saver.js';
import { SpeedMeter, summarizeFiles } from './metrics.js';
import { clientNameFromPublicKey } from './client-name.js';
import { pageSlice, renderPager as buildPager, fitPageSize } from './pagination.js';
import { RelaySocket, RELAY_PROTOCOL_VERSION } from '../net/signaling.js';
import { SESSION_RECOVERY_LIMITS, sessionRetryDelay } from '../net/retry.js';
import { SessionRecovery } from '../net/recovery.js';
import { generateIdentity, deriveConnection } from '../core/crypto.js';
import { b64uDecode, b64uEncode } from '../core/encoding.js';
import { SecureSession } from '../protocol/session.js';
import { openStagingStore, StorageError } from '../staging/store.js';
import { createMemoryFileSink } from '../staging/memory.js';
import { MAX_MEMORY_SINK_BYTES, MAX_SIGNAL_DATA_BYTES } from '../core/limits.js';
import { PreviewPlayer } from '../preview/player.js';
import { fileAction, previewAction, updateFileAction } from '../preview/entry-actions.js';
import { KeySetupRun, renderKeySetupPanel, syncKeySetupPanel } from './key-setup.js';
import { connectionPathKey, normalizeConnectionPath } from '../net/connection-path.js';
import {
  connectionFailureKey, connectionPhaseKey, normalizeConnectionFailure, normalizeConnectionPhase,
} from '../net/connection-diagnostics.js';
import { logConnectionEvent } from '../net/connection-log.js';
import {
  createSignalingDiagnostics, recordInboundSignalDropped, recordInboundSignalFrame,
  recordInboundSignalParsed, recordOutboundSignal, recordRelayError, signalTypeFromData,
  signalTypeFromParsed,
} from '../net/signaling-diagnostics.js';
import { receiveRoom } from './route.js';
import { renderAcknowledgement } from './ack.js';
import { ConnectionDialog } from './connection-dialog.js';

const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
const CLOSED_BODY = {
  unavailable: 'app.unavailable',
  rejected: 'app.rejected',
  host_left: 'app.hostEnded',
  connection_lost: 'app.sessionConnectionLost',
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
    this.closedNotice = null;
    this.hostGone = false;
    this.roomId = null;
    this.hostPubRaw = null;
    this.identity = null;
    this.connection = null;
    this.sas = null;
    this.setupRun = null;
    this.connectionPath = 'checking';
    this.connectionProgress = { phase: 'signaling', attempt: 0, initiator: 'h' };
    this.connectionFailure = null;
    this.signalingDiagnostics = createSignalingDiagnostics();
    this.initialConnectionOpen = false;
    this.connectionDialog = null;
    this.clientName = '';

    this.relay = null;
    this.connGen = 0;
    this.wsOnline = false;
    this.peerOnline = false;
    this.sessionTicket = null;
    this.reconnectTimer = null;

    this.session = null;
    this.manifest = null;
    this.fileStates = new Map();
    this.retainedFiles = new Map();
    this.downloadedFiles = new Set();
    this.saver = new FileSaver({
      root: this.root,
      lookup: (fileId) => {
        const f = this.manifest?.files.find((x) => x.id === fileId);
        if (!f) return null;
        const fs = this.fileStates.get(fileId);
        return { name: f.name, blob: fs?.status === 'ready' && fs.blob instanceof Blob ? fs.blob : null };
      },
      onDownloaded: (fileId) => this.onFileDownloaded(fileId),
      onSaveSettled: (fileId, outcome) => this.onFileSaveSettled(fileId, outcome),
      onStateChange: (fileId) => this.syncGuestFileRow(fileId),
    });
    this.player = new PreviewPlayer();
    this.staging = null;
    this.stagingPromise = null;
    this.stagingUnavailable = false;
    this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: 0 };
    this.transportOnline = false;
    this.speed = new SpeedMeter();
    this.destroyed = false;

    this.filePage = 1;
    this.filePageSize = 3;
    this.fileRowUnit = 0;
    this.paginationFrame = 0;
    this.progressFrame = 0;
    this.layoutMq = typeof matchMedia === 'function' ? matchMedia('(max-width: 1180px), (max-height: 760px), (pointer: coarse)') : null;
    this.onLayoutChange = () => {
      this.filePage = 1;
      this.render();
      this.schedulePagination();
    };
    this.onWindowResize = () => this.schedulePagination();
    this.onWindowOnline = () => this.retrySessionRelayNow();
    this.onVisibilityChange = () => {
      if (document.hidden) return;
      this.recovery?.check();
      if (this.reconnectTimer) this.retrySessionRelayNow();
    };
    this.layoutMq?.addEventListener?.('change', this.onLayoutChange);
    window.addEventListener('resize', this.onWindowResize, { passive: true });
    window.addEventListener('online', this.onWindowOnline);
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    this.render();
    this.updateBg();
    void this.boot();
  }

  shouldGuardExit() {
    return !this.destroyed && !['boot', 'intro', 'setup', 'joining', 'ended'].includes(this.phase);
  }

  shouldConfirmLeave() {
    if (this.destroyed) return false;
    if (this.initialConnectionOpen) return true;
    return !this.terminal && !['boot', 'intro', 'ended'].includes(this.phase);
  }

  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelKeySetup();
    this.dismissInitialConnectionDialog();
    this.player.close(false);
    this.saver.clear();
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('online', this.onWindowOnline);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.layoutMq?.removeEventListener?.('change', this.onLayoutChange);
    if (this.paginationFrame) cancelAnimationFrame(this.paginationFrame);
    if (this.progressFrame) cancelAnimationFrame(this.progressFrame);
    if (this.session) { this.session.dispose(); this.session = null; }
    this.dropRelay();
    this.closeStaging();
  }

  onLocaleChange() {
    this.render();
    this.updateBg();
    this.updateProgressUI();
    this.syncInitialConnectionDialog();
    this.player.onLocaleChange();
  }

  initialConnectionDialogView() {
    const failed = this.phase === 'ended' && Boolean(this.terminal);
    return {
      mode: failed ? 'failed' : 'connecting',
      phase: this.connectionProgress?.phase || 'signaling',
      statusKey: this.transportOnline ? 'app.connectionPhase.waiting' : null,
      failureKey: this.connectionFailure ? connectionFailureKey(this.connectionFailure) : null,
      terminalKey: failed ? this.terminal.bodyKey : null,
      vars: failed ? this.terminal.vars : undefined,
    };
  }

  showInitialConnectionDialog() {
    if (this.destroyed || this.initialConnectionOpen) return;
    this.initialConnectionOpen = true;
    this.connectionDialog = new ConnectionDialog({ onRequestLeave: () => this.requestLeave() });
    this.syncInitialConnectionDialog();
  }

  syncInitialConnectionDialog() {
    if (!this.initialConnectionOpen || this.destroyed) return;
    if (!this.connectionDialog) {
      this.connectionDialog = new ConnectionDialog({ onRequestLeave: () => this.requestLeave() });
    }
    this.connectionDialog.update(this.initialConnectionDialogView());
  }

  dismissInitialConnectionDialog() {
    if (this.connectionDialog) this.connectionDialog.close();
    this.connectionDialog = null;
    this.initialConnectionOpen = false;
  }

  requestLeave() {
    const close = document.querySelector('.xp-titlebar .titlebar-close');
    if (close instanceof HTMLElement) close.click();
    else window.location.assign('/');
  }

  dropRelay() {
    this.connGen += 1;
    this.clearRelayAttemptTimer();
    const relay = this.relay;
    this.relay = null;
    this.wsOnline = false;
    if (relay) relay.close();
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  clearRelayAttemptTimer() {
    if (this.relayAttemptTimer) { clearTimeout(this.relayAttemptTimer); this.relayAttemptTimer = null; }
  }

  stopRecovery() {
    const recovery = this.recovery;
    this.recovery = null;
    if (recovery) recovery.dispose();
  }

  startRecovery() {
    this.stopRecovery();
    this.recovery = new SessionRecovery({
      signaling: this.wsOnline && this.peerOnline,
      direct: this.transportOnline,
      onClose: () => this.handleConnectionTimeout(),
    });
  }

  syncRecoverySignaling() {
    this.recovery?.setSignaling(this.wsOnline && this.peerOnline);
  }

  // -------------------------------------------------------- staging/save/preview

  async createFileSink(fileId, size) {
    if (!this.stagingUnavailable) {
      try {
        if (!this.stagingPromise) this.stagingPromise = openStagingStore();
        const store = await this.stagingPromise;
        if (this.destroyed) throw new StorageError('unavailable');
        this.staging = store;
        return await store.createSink(fileId, size);
      } catch (err) {
        if (err instanceof StorageError && err.code !== 'unavailable') throw err;
        this.stagingUnavailable = true;
        this.stagingPromise = null;
        const store = this.staging;
        this.staging = null;
        if (store) void store.close().catch(() => {});
      }
    }
    if (size > MAX_MEMORY_SINK_BYTES) throw new StorageError('storage_too_large');
    return createMemoryFileSink(size);
  }

  closeStaging() {
    const store = this.staging;
    const pending = this.stagingPromise;
    this.staging = null;
    this.stagingPromise = null;
    if (store) void store.close().catch(() => {});
    else if (pending) void pending.then((s) => s.close()).catch(() => {});
  }

  previewItems() {
    const out = [];
    for (const f of this.visibleFiles()) {
      if (f.removed) {
        const retained = this.retainedFiles.get(f.id);
        if (retained?.blob instanceof Blob) out.push({ id: f.id, name: f.name, blob: retained.blob });
      } else {
        const fs = this.fileStates.get(f.id);
        if (fs?.status === 'ready' && fs.blob instanceof Blob) out.push({ id: f.id, name: f.name, blob: fs.blob });
      }
    }
    return out;
  }

  visibleFiles() {
    const out = [];
    for (const f of this.manifest?.files || []) out.push({ ...f, removed: false });
    for (const [id, entry] of this.retainedFiles) out.push({ ...entry.file, id, removed: true });
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  async startDownload(fileId) {
    if (this.destroyed) return;
    const file = this.manifest?.files.find((f) => f.id === fileId);
    const fs = this.fileStates.get(fileId);
    if (!file || !fs || fs.status !== 'available' || !this.session || !this.transportOnline) return;
    const session = this.session;
    const reset = () => {
      if (this.fileStates.get(fileId) !== fs) return;
      fs.status = 'available';
      this.syncGuestFileRow(fileId);
    };
    fs.status = 'preparing';
    this.syncGuestFileRow(fileId);
    let destination;
    try {
      // Ask for the destination now, while the click still carries user
      // activation. Browsers without the picker start transfer only and keep
      // the manual Save step because native downloads need a fresh gesture.
      destination = await this.saver.prepare(fileId);
    } catch {
      this.saver.forget(fileId);
      reset();
      return;
    }
    if (destination.status === 'cancelled') {
      reset();
      return;
    }
    if (this.destroyed || this.session !== session || this.fileStates.get(fileId) !== fs
      || !this.manifest?.files.some((f) => f.id === fileId) || !this.transportOnline
      || !session.requestFile(fileId)) {
      this.saver.forget(fileId);
      reset();
      return;
    }
    fs.status = 'requested';
    this.syncGuestFileRow(fileId);
  }

  onFileAction(fileId) {
    const file = this.visibleFiles().find((f) => f.id === fileId);
    if (!file) return;
    const view = this.guestFileView(file);
    if (view.ready) {
      void this.saver.save(fileId);
    } else if (!view.requested && view.canDownload) {
      void this.startDownload(fileId);
    }
  }

  onFileDownloaded(fileId) {
    this.downloadedFiles.add(fileId);
    if (this.retainedFiles.has(fileId)) this.render();
  }

  onFileSaveSettled(fileId, outcome) {
    if (outcome === 'downloaded') return;
    const retained = this.retainedFiles.get(fileId);
    if (!retained || this.downloadedFiles.has(fileId)) return;
    const active = (this.manifest?.files || []).some((f) => f.id === fileId);
    if (active) return;
    this.retainedFiles.delete(fileId);
    this.session?.releaseRemovedFile(fileId);
    this.render();
    this.updateProgressUI();
  }

  openPreview(fileId, trigger) {
    if (this.destroyed || !this.previewItems().some((item) => item.id === fileId)) return;
    this.player.open(this.previewItems(), fileId, {
      trigger,
      restoreFocus: () => this.root.querySelector(`[data-preview-id="${Number(fileId)}"]`),
    });
  }

  // --------------------------------------------------------------------- boot

  async boot() {
    let roomId = null;
    let hostPub = null;
    try {
      roomId = receiveRoom(location.pathname);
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
      if (typeof keyText !== 'string' || keyText.length === 0 || keyText.length > 100) {
        this.invalid('app.invalidLink.key');
        return;
      }
      hostPub = b64uDecode(keyText);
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
    this.hostPubRaw = hostPub;
    this.phase = 'intro';
    this.render();
    this.updateBg();
  }

  async beginSetup() {
    if (this.destroyed || this.phase !== 'intro' || !this.roomId || !this.hostPubRaw) return;
    const roomId = this.roomId;
    const hostPub = this.hostPubRaw;
    this.phase = 'setup';
    const run = new KeySetupRun({ onTick: (state) => this.onKeySetupState(state) });
    this.setupRun = run;
    this.render();
    this.updateBg();
    try {
      await run.run(async () => {
        const identity = await generateIdentity();
        const connection = await deriveConnection({
          privateKey: identity.privateKey, hostPubRaw: hostPub, guestPubRaw: identity.publicKeyRaw, roomId, role: 'g',
        });
        if (this.destroyed || this.setupRun !== run || this.phase !== 'setup') return null;
        this.setupRun = null;
        this.identity = identity;
        this.connection = connection;
        this.sas = connection.sas;
        this.clientName = clientNameFromPublicKey(identity.publicKeyRaw);
        this.phase = 'joining';
        this.render();
        this.updateBg();
        this.openRelay('join');
        return { identity, connection };
      });
    } catch {
      if (this.destroyed || this.setupRun !== run) return;
      this.setupRun = null;
      this.invalid('app.invalidLink.key');
      return;
    }
  }

  cancelKeySetup() {
    const run = this.setupRun;
    this.setupRun = null;
    if (run) run.cancel();
  }

  onKeySetupState(state) {
    if (this.destroyed || this.phase !== 'setup') return;
    syncKeySetupPanel(this.root, state);
  }

  invalid(reasonKey) {
    this.phase = 'ended';
    this.terminal = { titleKey: 'app.invalidLinkTitle', bodyKey: reasonKey, vars: {}, isError: false };
    this.render();
    this.updateBg();
    this.updateProgressUI();
  }

  // ------------------------------------------------------------------- relay

  openRelay(purpose) {
    const gen = ++this.connGen;
    this.clearRelayAttemptTimer();
    const relay = new RelaySocket({
      onOpen: () => {
        if (gen !== this.connGen) return;
        if (purpose === 'join' && this.identity) {
          this.wsOnline = true;
          relay.send({ type: 'join', v: RELAY_PROTOCOL_VERSION, room: this.roomId, pub: b64uEncode(this.identity.publicKeyRaw) });
        } else if (purpose === 'resume' && this.sessionTicket) {
          // A resume socket is not bound to the session until `resumed`;
          // keep session signaling and sends unavailable until then.
          relay.send({ type: 'resume', ticket: this.sessionTicket });
        }
      },
      onMessage: (msg) => {
        if (gen !== this.connGen) return;
        this.handleRelayMessage(msg);
      },
      onClose: () => {
        if (gen !== this.connGen) return;
        this.clearRelayAttemptTimer();
        this.wsOnline = false;
            this.handleRelayClose();
      },
    });
    this.relay = relay;
    relay.connect();
    if (purpose === 'resume') this.armRelayAttempt(gen);
  }

  armRelayAttempt(gen) {
    this.clearRelayAttemptTimer();
    const recovery = this.recovery;
    let timeout = SESSION_RECOVERY_LIMITS.attemptTimeoutMs;
    if (recovery && !recovery.directStable && !recovery.direct) {
      timeout = Math.min(timeout, Math.max(1, recovery.remainingMs()));
    }
    this.relayAttemptTimer = setTimeout(() => {
      this.relayAttemptTimer = null;
      if (gen !== this.connGen || this.destroyed || !this.session || this.hostGone) return;
      this.dropRelay();
      this.wsOnline = false;
        this.peerOnline = false;
      this.recovery?.setSignaling(false);
      if (!this.session) return;
      this.scheduleSessionReconnect();
    }, timeout);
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
          }
          return;
        case 'accepted':
          if (this.phase === 'waiting') this.handleAccepted(msg);
          return;
        case 'closed': {
          const reason = typeof msg.reason === 'string' && Object.hasOwn(CLOSED_BODY, msg.reason)
            ? msg.reason
            : 'unavailable';
          const key = CLOSED_BODY[reason];
          const tooMany = reason === 'rate_limited' || reason === 'busy' || reason === 'room_full';
          this.finishTerminal({ titleKey: tooMany ? 'app.couldNotJoinTitle' : 'app.endedTitle', bodyKey: key, vars: { max: this.config.maxClients }, isError: tooMany });
          return;
        }
        default:
          return;
      }
    }
    switch (msg.type) {
      case 'signal': {
        recordInboundSignalFrame(this.signalingDiagnostics);
        if (typeof msg.data !== 'string' || msg.data.length === 0) {
          recordInboundSignalDropped(this.signalingDiagnostics, msg.data?.length > MAX_SIGNAL_DATA_BYTES ? 'oversized' : 'malformedOuter');
          return;
        }
        if (msg.data.length > MAX_SIGNAL_DATA_BYTES) {
          recordInboundSignalDropped(this.signalingDiagnostics, 'oversized');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(msg.data);
        } catch {
          recordInboundSignalDropped(this.signalingDiagnostics, 'parseFailed');
          return;
        }
        const type = signalTypeFromParsed(parsed);
        recordInboundSignalParsed(this.signalingDiagnostics, type);
        if (type === 'other') {
          recordInboundSignalDropped(this.signalingDiagnostics, 'invalidType');
          return;
        }
        if (!this.session) {
          recordInboundSignalDropped(this.signalingDiagnostics, 'noSession');
          return;
        }
        this.session.handleSignal(parsed);
        return;
      }
      case 'peer_offline':
        this.peerOnline = false;
        this.session.noteSignal(this.wsOnline, false);
        this.syncRecoverySignaling();
        return;
      case 'peer_online':
        this.peerOnline = true;
        this.session.noteSignal(this.wsOnline, true);
        this.syncRecoverySignaling();
        return;
      case 'error':
        recordRelayError(this.signalingDiagnostics, msg.code);
        if (msg.code === 'peer_offline') {
          this.peerOnline = false;
          this.session.noteSignal(this.wsOnline, false);
          this.syncRecoverySignaling();
        }
        return;
      case 'resumed':
        this.clearRelayAttemptTimer();
        this.wsOnline = true;
        this.peerOnline = Boolean(msg.peerOnline);
        this.reconnectAttempts = 0;
        this.syncRecoverySignaling();
        this.session.noteSignal(true, this.peerOnline);
        this.render();
        this.updateBg();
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
      this.syncRecoverySignaling();
      if (!this.session) return;
      this.scheduleSessionReconnect();
      return;
    }
    if (this.phase === 'joining' || this.phase === 'waiting') {
      this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.connectionLostGuest', vars: {}, isError: false });
    }
  }

  scheduleSessionReconnect(immediate = false) {
    if (this.destroyed || !this.session || !this.sessionTicket || this.reconnectTimer || this.hostGone) return;
    const recovery = this.recovery;
    if (recovery) {
      recovery.check();
      if (!this.session || !recovery.canRetrySignaling()) return;
    }
    const delay = immediate ? 0 : sessionRetryDelay(++this.reconnectAttempts);
    let wait = delay;
    if (recovery && !recovery.directStable && !recovery.direct) {
      wait = Math.min(delay, recovery.remainingMs());
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSessionResume();
    }, wait);
  }

  openSessionResume() {
    if (this.destroyed || this.terminal || this.hostGone || !this.session || !this.sessionTicket) return;
    const recovery = this.recovery;
    if (recovery) {
      recovery.check();
      if (!this.session || !recovery.canRetrySignaling()) return;
    }
    this.dropRelay();
    this.openRelay('resume');
  }

  retrySessionRelayNow() {
    if (!this.reconnectTimer) return;
    this.clearReconnectTimer();
    this.openSessionResume();
  }

  handleSessionClosed(reason) {
    if (!this.session || this.terminal) return;
    if (reason === 'removed' || reason === 'rejected' || reason === 'connection_lost') {
      this.handleHostGone(reason);
      return;
    }
    if (reason === 'host_left' || reason === 'expired' || reason === 'invalid_ticket' || reason === 'unavailable') {
      this.handleSignalingGone(reason);
      return;
    }
    this.dropRelay();
    this.scheduleSessionReconnect();
  }

  handleSignalingGone(reason) {
    this.hostGone = true;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    this.dropRelay();
    this.peerOnline = false;
    this.wsOnline = false;
    this.session?.noteSignal(false, false);
    if (this.session && this.transportOnline) {
      // Signaling is gone permanently, but an authenticated direct transport
      // is independent of the relay and keeps delivering until it closes.
      this.updateBg();
      this.render();
      return;
    }
    if (this.hasSavableFiles()) {
      this.closeWithFiles();
      return;
    }
    const bodyKey = reason === 'removed' ? 'app.removedByHost' : 'app.hostEnded';
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey, vars: {}, isError: false });
  }

  handleHostGone(reason) {
    const session = this.session;
    this.hostGone = true;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    this.dropRelay();
    this.peerOnline = false;
    this.wsOnline = false;
    this.transportOnline = false;
    if (session) session.noteSignal(false, false);
    const removed = reason === 'removed';
    const lost = reason === 'connection_lost';
    if (this.hasSavableFiles()) {
      this.closeWithFiles({
        textKey: removed ? 'app.removedByHost' : (lost ? 'app.sessionConnectionLost' : 'app.sessionClosedFiles'),
      });
      return;
    }
    const bodyKey = removed ? 'app.removedByHost' : (lost ? 'app.sessionConnectionLost' : 'app.hostEnded');
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey, vars: {}, isError: false });
  }

  handleConnectionTimeout() {
    if (this.destroyed || this.terminal || !this.session || this.phase === 'closed' || this.phase === 'ended') return;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.dropRelay();
    this.peerOnline = false;
    this.wsOnline = false;
    this.session.noteSignal(false, false);
    if (this.hasSavableFiles()) {
      this.closeWithFiles({ textKey: 'app.sessionConnectionLost' });
      return;
    }
    this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.sessionConnectionLost', vars: {}, isError: false });
  }

  hasSavableFiles() {
    if (this.retainedFiles?.size > 0) return true;
    for (const f of this.manifest?.files || []) {
      const fs = this.fileStates?.get(f.id);
      if (fs?.status === 'ready' && fs.blob instanceof Blob) return true;
    }
    return false;
  }

  closeWithFiles({ textKey = 'app.sessionClosedFiles', vars = {}, isError = false } = {}) {
    const session = this.session;
    this.player.close(false);
    this.saver.forgetPrepared();
    this.session = null;
    this.sessionTicket = null;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    if (session) session.dispose();
    this.dropRelay();
    this.transportOnline = false;
    this.peerOnline = false;
    if (this.manifest) {
      const files = this.manifest.files.filter((f) => {
        const fs = this.fileStates.get(f.id);
        return fs?.status === 'ready' && fs.blob instanceof Blob;
      });
      const kept = new Set(files.map((f) => f.id));
      for (const id of [...this.fileStates.keys()]) if (!kept.has(id)) this.fileStates.delete(id);
      this.manifest = { ...this.manifest, files };
    }
    this.phase = 'closed';
    this.closedNotice = { textKey, vars, isError };
    this.render();
    this.updateBg();
    this.updateProgressUI();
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
        signalingDiagnostics: this.signalingDiagnostics,
        sendSignal: (data) => this.sendSignal(data),
        onEvent: (type, detail) => this.onSessionEvent(type, detail),
        createFileSink: (fileId, size) => this.createFileSink(fileId, size),
      });
    } catch {
      this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: 'app.invalidLink.crypto', vars: {}, isError: true });
      return;
    }
    this.session = session;
    this.sessionTicket = msg.ticket;
    this.transportOnline = false;
    this.peerOnline = true;
    this.connectionPath = 'checking';
    this.connectionProgress = { phase: 'signaling', attempt: 0, initiator: 'h' };
    this.connectionFailure = null;
    this.reconnectAttempts = 0;
    this.phase = 'connecting';
    this.startRecovery();
    this.render();
    this.updateBg();
    this.showInitialConnectionDialog();
    session.noteSignal(this.wsOnline, true);
  }

  sendSignal(data) {
    const type = signalTypeFromData(data);
    if (!this.relay || !this.wsOnline) {
      recordOutboundSignal(this.signalingDiagnostics, type, false);
      return false;
    }
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_SIGNAL_DATA_BYTES) {
      recordOutboundSignal(this.signalingDiagnostics, type, false);
      return false;
    }
    const ok = this.relay.send({ type: 'signal', data });
    recordOutboundSignal(this.signalingDiagnostics, type, ok);
    return ok;
  }

  // ------------------------------------------------------------ session events

  onSessionEvent(type, detail = {}) {
    if (!this.destroyed) {
      if (type === 'connection-progress') logConnectionEvent({ kind: 'progress', role: 'g', ...detail });
      else if (type === 'connection-trace') logConnectionEvent({ kind: 'trace', role: 'g', ...detail });
      else if (type === 'connection-failure') logConnectionEvent({ kind: 'failed', role: 'g', ...detail });
      else if (type === 'connection-connected') logConnectionEvent({ kind: 'connected', role: 'g', ...detail });
    }
    if (this.destroyed || this.terminal || this.phase === 'ended'
      || this.phase === 'closed' || this.phase === 'storage') return;
    switch (type) {
      case 'transport':
        this.transportOnline = detail.state === 'online';
        if (this.transportOnline) this.connectionFailure = null;
        this.recovery?.setDirect(this.transportOnline);
        if (this.destroyed || this.terminal || !this.session || this.phase === 'closed' || this.phase === 'ended') return;
        if (!this.transportOnline && this.hostGone) {
          if (this.hasSavableFiles()) this.closeWithFiles();
          else this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.hostEnded', vars: {}, isError: false });
          return;
        }
        if (this.phase !== 'ended' && this.phase !== 'closed') {
          this.render();
          this.updateBg();
          this.syncInitialConnectionDialog();
        }
        return;
      case 'connection-progress':
        this.connectionProgress = {
          phase: normalizeConnectionPhase(detail?.phase),
          attempt: Number.isInteger(detail?.attempt) ? detail.attempt : 0,
          initiator: detail?.initiator === 'g' ? 'g' : 'h',
        };
        if (this.connectionProgress.phase !== 'retrying') this.connectionFailure = null;
        this.updateConnectionPathUI();
        this.syncInitialConnectionDialog();
        return;
      case 'connection-failure':
        this.connectionFailure = normalizeConnectionFailure(detail?.reason);
        this.connectionProgress = { ...this.connectionProgress, phase: 'retrying' };
        this.updateConnectionPathUI();
        this.syncInitialConnectionDialog();
        return;
      case 'connection-path':
        this.connectionPath = normalizeConnectionPath(detail?.state);
        this.updateConnectionPathUI();
        return;
      case 'manifest':
        this.player.close(false);
        this.saver.clear();
        this.downloadedFiles.clear();
        this.retainedFiles.clear();
        this.manifest = detail.manifest;
        this.fileStates = new Map();
        for (const f of this.manifest.files) this.fileStates.set(f.id, { status: 'available', bytes: 0, blob: null });
        this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: this.manifest.files.reduce((s, f) => s + f.size, 0) };
        this.filePage = 1;
        this.closedNotice = null;
        if (!this.session || !this.session.acceptManifest()) {
          this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.unavailable', vars: {}, isError: false });
          return;
        }
        this.phase = 'transfer';
        this.render();
        this.updateBg();
        this.updateProgressUI();
        this.dismissInitialConnectionDialog();
        return;
      case 'manifest-update': {
        const previous = new Map((this.manifest?.files || []).map((f) => [f.id, f]));
        for (const fileId of detail.removed) {
          const file = previous.get(fileId);
          const fs = this.fileStates.get(fileId);
          if (!file) continue;
          const downloaded = this.downloadedFiles.has(fileId);
          const saving = this.saver.isSaving(fileId);
          if ((downloaded || saving) && fs?.blob instanceof Blob) {
            this.retainedFiles.set(fileId, { file, blob: fs.blob });
            this.session?.retainRemovedFile(fileId);
          } else {
            this.session?.releaseRemovedFile(fileId);
            this.saver.forget(fileId);
          }
          this.fileStates.delete(fileId);
        }
        const nextStates = new Map();
        for (const f of detail.manifest.files) {
          nextStates.set(f.id, this.fileStates.get(f.id) || { status: 'available', bytes: 0, blob: null });
        }
        this.manifest = detail.manifest;
        this.fileStates = nextStates;
        let totalBytes = 0;
        let totalSize = 0;
        for (const f of this.manifest.files) {
          const fs = this.fileStates.get(f.id);
          totalSize += f.size;
          if (fs?.status === 'ready') totalBytes += f.size;
          else if (fs) totalBytes += Math.min(f.size, fs.bytes || 0);
        }
        this.progress = { fileId: 0, bytes: 0, size: 0, totalBytes, totalSize };
        this.render();
        this.updateBg();
        this.updateProgressUI();
        this.player.refresh(this.previewItems());
        return;
      }
      case 'progress':
        this.progress = detail;
        {
          const fs = this.fileStates.get(detail.fileId);
          if (fs && fs.status !== 'ready') {
            fs.bytes = detail.bytes;
            if (fs.status === 'available') fs.status = 'requested';
            if (detail.bytes > 0) fs.status = 'receiving';
          }
        }
        this.speed.sample(detail.totalBytes || 0, nowMs());
        if (this.phase === 'paused') { this.phase = 'transfer'; this.render(); }
        this.scheduleProgressUI();
        return;
      case 'file-ready': {
        const f = this.manifest?.files.find((x) => x.id === detail.fileId);
        this.fileStates.set(detail.fileId, { status: 'ready', bytes: f ? f.size : 0, blob: detail.blob, name: detail.name });
        this.render();
        this.updateProgressUI();
        this.player.refresh(this.previewItems());
        if (this.saver.hasPrepared(detail.fileId)) void this.saver.save(detail.fileId);
        return;
      }
      case 'paused':
        this.phase = 'paused';
        this.render();
        this.updateBg();
        return;
      case 'resumed':
        if (this.phase === 'paused') this.phase = 'transfer';
        this.render();
        this.updateBg();
        return;
      case 'complete':
        // Completion only describes the current file snapshot. The host can
        // add files later, so the guest stays in its active session view.
        return;
      case 'peer-ended':
        if (this.hasSavableFiles()) {
          this.closeWithFiles();
          return;
        }
        this.finishTerminal({ titleKey: 'app.endedTitle', bodyKey: 'app.peerEnded', vars: {}, isError: false });
        return;
      case 'peer-aborted':
        if (this.hasSavableFiles()) {
          this.closeWithFiles({ textKey: fatalReasonKey(detail.code, true), vars: { code: detail.code || 'unknown' }, isError: true });
          return;
        }
        this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: fatalReasonKey(detail.code, true), vars: { code: detail.code || 'unknown' }, isError: true });
        return;
      case 'fatal':
        if (this.hasSavableFiles()) {
          this.closeWithFiles({ textKey: fatalReasonKey(detail.code), vars: { code: detail.code || 'unknown' }, isError: true });
          return;
        }
        this.finishTerminal({ titleKey: 'app.fatalTitle', bodyKey: fatalReasonKey(detail.code), vars: { code: detail.code || 'unknown' }, isError: true });
        return;
      case 'storage-error':
        this.handleStorageError();
        return;
      default:
        return;
    }
  }

  finishTerminal({ titleKey, bodyKey, vars = {}, isError = false }) {
    const session = this.session;
    this.player.close(false);
    this.saver.clear();
    this.session = null;
    this.sessionTicket = null;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    if (session) session.dispose();
    this.dropRelay();
    this.closeStaging();
    this.retainedFiles.clear();
    this.downloadedFiles.clear();
    this.transportOnline = false;
    this.peerOnline = false;
    this.phase = 'ended';
    this.closedNotice = null;
    this.terminal = { titleKey, bodyKey, vars, isError };
    this.render();
    this.updateBg();
    this.updateProgressUI();
    this.syncInitialConnectionDialog();
  }

  handleStorageError() {
    if (this.terminal || this.phase === 'ended') return;
    const session = this.session;
    this.session = null;
    this.sessionTicket = null;
    this.clearReconnectTimer();
    this.clearRelayAttemptTimer();
    this.stopRecovery();
    this.retainedFiles.clear();
    this.downloadedFiles.clear();
    this.saver.forgetPrepared();
    if (session) session.dispose();
    this.dropRelay();
    this.transportOnline = false;
    this.peerOnline = false;
    this.phase = 'storage';
    this.render();
    this.updateBg();
    this.updateProgressUI();
  }

  // ----------------------------------------------------------------- rendering

  updateBg() {
    const files = this.manifest?.files || [];
    const summary = summarizeFiles(files);
    let mode = 'idle';
    let clients = 0;
    let progress = 0;
    switch (this.phase) {
      case 'setup': mode = 'connecting'; break;
      case 'joining': mode = 'joining'; clients = 1; break;
      case 'waiting': mode = 'waiting'; clients = 1; break;
      case 'connecting': mode = 'connecting'; clients = 1; break;
      case 'transfer':
        if (!files.length) mode = 'waiting';
        else mode = 'transferring';
        clients = 1;
        progress = this.progressRatio();
        break;
      case 'paused': mode = 'paused'; clients = 1; progress = this.progressRatio(); break;
      case 'storage': mode = 'error'; clients = 0; break;
      case 'closed': mode = 'idle'; clients = 0; break;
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
    const sent = this.progress.totalBytes || 0;
    return total > 0 ? percent(sent, total) : 0;
  }

  guestFileView(file) {
    const retained = Boolean(file.removed);
    const retainedEntry = retained ? this.retainedFiles.get(file.id) : null;
    const fs = retained ? null : this.fileStates.get(file.id);
    const ready = retained ? retainedEntry?.blob instanceof Blob : fs?.status === 'ready' && fs?.blob instanceof Blob;
    const requested = !ready && !retained && ['preparing', 'requested', 'receiving'].includes(fs?.status);
    const canDownload = !retained && !ready && !requested
      && Boolean(this.session && this.transportOnline)
      && !['closed', 'ended', 'storage'].includes(this.phase);
    const saveState = retained
      ? (ready ? { status: 'saved', progress: 1 } : null)
      : this.saver.get(file.id);
    let ratio = 0;
    if (ready) ratio = 1;
    else if (fs) {
      const total = Number.isFinite(file.size) && file.size > 0 ? file.size : 0;
      ratio = total > 0 ? percent(fs.bytes || 0, total) : 0;
    }
    return { retained, fs, ready, requested, canDownload, saveState, ratio };
  }

  guestFilePaused(view) {
    return this.phase === 'paused' && !view.ready;
  }

  guestFileStatus(view) {
    const saveStatus = view.saveState?.status;
    if (view.retained) return t('app.saved');
    if (saveStatus === 'saved') return t('app.saved');
    if (saveStatus === 'saving') return t('app.fileStatusSaving');
    if (saveStatus === 'error') return t('app.fileStatusSaveFailed');
    if (view.ready) return t('app.fileStatusReady');
    const ratio = Math.round(view.ratio * 100);
    if (this.guestFilePaused(view)) {
      return ratio > 0 ? t('app.fileStatusPaused', { percent: ratio }) : t('app.clientPaused');
    }
    if (view.requested) {
      if (view.fs?.status === 'receiving' || (view.fs?.bytes || 0) > 0) {
        return t('app.fileStatusDownloading', { percent: ratio });
      }
      return t('app.fileStatusRequested');
    }
    return t('app.fileStatusAvailable');
  }

  syncGuestFileRow(fileId) {
    if (this.destroyed) return;
    const file = this.visibleFiles().find((f) => f.id === fileId);
    if (!file) return;
    const view = this.guestFileView(file);
    const status = this.root.querySelector(`[data-guest-status="${Number(fileId)}"]`);
    if (status) status.textContent = this.guestFileStatus(view);
    const bar = this.root.querySelector(`[data-guest-bar="${Number(fileId)}"]`);
    if (bar) bar.value = view.ratio;
    updateFileAction(this.root, fileId, file.name, view);
  }

  scheduleProgressUI() {
    if (this.destroyed || this.progressFrame) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.updateProgressUI();
      return;
    }
    this.progressFrame = requestAnimationFrame(() => {
      this.progressFrame = 0;
      this.updateProgressUI();
    });
  }

  updateProgressUI() {
    if (this.destroyed) return;
    for (const file of this.visibleFiles()) this.syncGuestFileRow(file.id);
    this.updateBg();
  }

  calloutBox(text, kind = 'info') {
    return el('div', { class: `callout callout-${kind}`, role: kind === 'danger' ? 'alert' : 'status' }, text);
  }

  windowTitleKey() {
    if (this.phase === 'intro') return 'app.ackTitle';
    if (this.phase === 'ended') return this.terminal?.titleKey || 'app.endedTitle';
    if (this.phase === 'closed') return 'app.endedTitle';
    if (this.phase === 'transfer' && (this.manifest?.files || []).length === 0) return 'app.waitingFilesTitle';
    if (this.phase === 'connecting' || this.phase === 'transfer' || this.phase === 'paused' || this.phase === 'storage') return 'app.transferTitle';
    return 'app.titleGuest';
  }

  screen(...children) {
    clear(this.root);
    const titleKey = this.windowTitleKey();
    setWindowTitle(t(titleKey));
    this.root.append(el('div', { class: 'screen guest-screen' },
      this.phase === 'intro' ? null : el('h1', { class: 'sr-only', text: t(titleKey) }),
      ...children,
    ));
  }

  renderWorkspace(mainChildren, overlays = []) {
    const nodes = Array.isArray(mainChildren) ? mainChildren : [mainChildren];
    return el('div', { class: 'guest-layout' },
      overlays.filter(Boolean).map((node) => el('div', { class: 'host-toast' }, node)),
      el('div', { class: 'guest-main' }, ...nodes),
    );
  }

  guestConnectionView() {
    if (this.phase === 'closed' || this.phase === 'ended' || this.phase === 'storage') {
      return { state: 'unavailable', key: 'app.connectionState.disconnected' };
    }
    if (!this.session) return { state: 'checking', key: 'app.connectionPath.checking' };
    if (this.phase === 'connecting') {
      return { state: 'checking', key: connectionPhaseKey(this.connectionProgress?.phase) };
    }
    if (!this.transportOnline) {
      if (this.hostGone) return { state: 'unavailable', key: 'app.connectionState.disconnected' };
      return { state: 'checking', key: 'app.connectionState.reconnecting' };
    }
    const state = normalizeConnectionPath(this.connectionPath);
    return { state, key: connectionPathKey(state) };
  }

  guestConnectionDetailKey() {
    if (this.transportOnline || !this.session || !this.connectionFailure) return null;
    if (this.phase === 'closed' || this.phase === 'ended' || this.phase === 'storage') return null;
    return connectionFailureKey(this.connectionFailure);
  }

  updateConnectionPathUI() {
    if (this.destroyed) return;
    const view = this.guestConnectionView();
    for (const node of this.root.querySelectorAll('[data-guest-path]')) {
      node.className = `connection-path path-${view.state}`;
      const label = node.querySelector('.connection-path-text');
      if (label) label.textContent = t(view.key);
    }
    const detailKey = this.guestConnectionDetailKey();
    for (const node of this.root.querySelectorAll('[data-guest-connection-detail]')) {
      node.textContent = detailKey ? t(detailKey) : '';
      node.hidden = !detailKey;
    }
  }

  guestHeader() {
    if (!this.clientName || !this.sas) return null;
    const connection = this.guestConnectionView();
    const detailKey = this.guestConnectionDetailKey();
    const symbols = this.sas.symbols.join(' ');
    const digits = `${this.sas.digits.slice(0, 3)} ${this.sas.digits.slice(3)}`;
    return el('section', { class: 'xp-panel guest-session-panel' },
      el('div', { class: 'guest-header' },
        el('div', { class: 'guest-header-item guest-header-name' },
          el('span', { class: 'guest-header-label', text: t('app.headerClient') }),
          el('strong', { class: 'guest-client-name', text: this.clientName }),
        ),
        el('div', { class: 'guest-header-item guest-header-connection' },
          el('span', { class: 'guest-header-label', text: t('app.headerConnection') }),
          el('span', { class: `connection-path path-${connection.state}`, dataset: { guestPath: '' } },
            el('span', { class: 'connection-path-dot', 'aria-hidden': 'true' }),
            el('span', { class: 'connection-path-text', text: t(connection.key) }),
          ),
          el('span', {
            class: 'connection-detail', dataset: { guestConnectionDetail: '' },
            role: 'status', 'aria-live': 'polite',
            text: detailKey ? t(detailKey) : '', hidden: !detailKey,
          }),
        ),
        el('div', { class: 'guest-header-item guest-header-code' },
          el('span', { class: 'guest-header-label', text: t('app.sasShort') }),
          el('span', { class: 'sas-compact' },
            el('span', { class: 'sas-mini-symbols', text: symbols }),
            el('span', { class: 'sas-mini-digits', text: digits }),
          ),
        ),
      ),
    );
  }

  // -------------------------------------------------------------- pagination

  isCompactLayout() {
    return Boolean(this.layoutMq?.matches);
  }

  slicePage(items) {
    const result = pageSlice(items, this.filePageSize, this.filePage, this.isCompactLayout());
    this.filePage = result.page;
    return result;
  }

  renderPager(page, pages) {
    if (this.isCompactLayout()) return null;
    return buildPager(page, pages, 'guestPager', (next) => this.setPage(next));
  }

  setPage(page) {
    this.filePage = Math.max(1, page);
    this.render();
  }

  schedulePagination() {
    if (this.destroyed || this.paginationFrame || this.isCompactLayout()) return;
    this.paginationFrame = requestAnimationFrame(() => {
      this.paginationFrame = 0;
      this.syncPagination();
    });
  }

  syncPagination() {
    if (this.destroyed || this.isCompactLayout()) return;
    const viewport = this.root.querySelector('[data-guest-viewport]');
    if (!viewport) return;
    const fit = fitPageSize(viewport, '.file-row', this.fileRowUnit, this.filePageSize);
    if (fit.unit !== this.fileRowUnit || fit.size !== this.filePageSize) {
      this.fileRowUnit = fit.unit;
      this.filePageSize = fit.size;
      this.render();
    }
  }

  // ---------------------------------------------------------------- rendering

  render() {
    if (this.destroyed) return;
    switch (this.phase) {
      case 'boot':
        this.screen(this.renderWorkspace([el('div', { class: 'center-stage' }, el('p', { class: 'muted', text: t('app.loading') }))]));
        break;
      case 'intro': this.renderIntro(); break;
      case 'setup': this.renderSetup(); break;
      case 'joining': this.renderJoining(); break;
      case 'waiting': this.renderWaiting(); break;
      case 'connecting':
      case 'transfer':
      case 'paused':
      case 'storage': this.renderSession(); break;
      case 'closed': this.renderClosed(); break;
      case 'ended': this.renderTerminal(); break;
      default:
        this.screen(this.renderWorkspace([el('div', { class: 'center-stage' }, el('p', { class: 'muted', text: t('app.loading') }))]));
    }
    this.schedulePagination();
  }

  renderIntro() {
    this.screen(renderAcknowledgement({
      titleKey: 'app.guestAckTitle',
      subtitleKey: 'app.guestAckSub',
      notices: [
        ['app.guestAckTrustTitle', 'app.guestAckTrust'],
        ['app.guestAckCodeTitle', 'app.guestAckCode'],
        ['app.guestAckFilesTitle', 'app.guestAckFiles'],
        ['app.guestAckIpTitle', 'app.guestAckIp'],
      ],
      actions: [
        el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
        el('button', { type: 'button', class: 'btn btn-primary', text: t('app.guestAckContinue'), onclick: () => { void this.beginSetup(); } }),
      ],
    }));
  }

  renderSetup() {
    this.screen(this.renderWorkspace(el('div', { class: 'setup-stage' }, renderKeySetupPanel(this.setupRun?.state))));
  }

  renderJoining() {
    this.screen(this.renderWorkspace([
      this.guestHeader(),
      el('div', { class: 'center-stage' },
        el('div', { class: 'xp-panel state-card' },
          el('div', { class: 'spinner', 'aria-hidden': 'true' }),
          el('h2', { text: t('app.joiningTitle') }),
          el('p', { class: 'muted', text: t('app.joiningBody') }),
        ),
      ),
    ]));
  }

  renderWaiting() {
    this.screen(this.renderWorkspace([
      this.guestHeader(),
      el('div', { class: 'center-stage' },
        el('div', { class: 'xp-panel verify-card' },
          el('h2', { text: t('app.waitingGuestTitle') }),
          el('p', { class: 'muted', text: t('app.waitingGuestBody') }),
        ),
      ),
    ]));
  }

  renderGuestFileRow(file, withProgress) {
    const view = this.guestFileView(file);
    const ext = file.name.includes('.') ? file.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
    const status = this.guestFileStatus(view);
    const row = el('li', { class: `file-row transfer-row${view.ready ? ' is-complete' : ''}${this.guestFilePaused(view) ? ' is-paused' : ''}${view.retained ? ' is-retained' : ''}`, dataset: { guestId: file.id } },
      el('div', { class: 'file-top' },
        el('div', { class: 'file-info' },
          el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
          el('div', { class: 'file-name-wrap' },
            el('strong', { class: 'file-name', title: file.name, text: file.name }),
            el('span', { class: 'file-sub' },
              el('span', { text: formatBytes(file.size, getLocale()) }),
              el('span', { class: 'file-row-status', dataset: { guestStatus: file.id }, text: status }),
            ),
          ),
        ),
        el('div', { class: 'file-row-end' },
          el('div', { class: 'file-row-buttons' },
            previewAction({ id: file.id, name: file.name, ready: view.ready, onOpen: (id, trigger) => this.openPreview(id, trigger) }),
            view.retained
              ? el('button', {
                type: 'button', class: 'btn btn-small btn-save is-saved', disabled: true,
                'aria-label': t('app.savedFileAria', { file: file.name }), title: t('app.savedFile'), text: t('app.saved'),
              })
              : fileAction({
                id: file.id, name: file.name, view,
                onAction: (id) => this.onFileAction(id),
              }),
          ),
        ),
      ),
      withProgress
        ? el('progress', {
          class: 'progress file-progress', 'data-guest-bar': file.id, max: '1', step: 'any',
          value: String(view.ratio), 'aria-label': t('app.fileProgressLabel', { file: file.name }),
        })
        : null,
    );
    return row;
  }

  renderGuestFilesPanel(files, controls = []) {
    const panel = el('section', { class: 'xp-panel files-panel' });
    const headActions = el('div', { class: 'files-head-controls' },
      el('span', { class: 'file-count', text: String(files.length) }),
      ...controls,
    );
    panel.append(el('div', { class: 'panel-head files-head' },
      el('div', { class: 'files-head-copy' },
        el('h2', { class: 'section-label', text: t('app.manifestTitle') }),
      ),
      headActions,
    ));
    const { items, page, pages } = this.slicePage(files);
    const viewport = el('div', { class: 'paged-viewport', dataset: { guestViewport: '' } });
    if (items.length) {
      const list = el('ul', { class: 'file-list transfer-list' });
      for (const file of items) list.append(this.renderGuestFileRow(file, true));
      viewport.append(list);
    }
    panel.append(viewport);
    const pager = this.renderPager(page, pages);
    if (pager) panel.append(pager);
    return panel;
  }

  renderSession() {
    const storageBlocked = this.phase === 'storage';
    const files = this.visibleFiles();
    const overlays = [];
    if (storageBlocked) {
      overlays.push(el('div', { class: 'callout callout-danger', role: 'alert' },
        el('strong', { text: t('app.storageBlockedTitle') }),
        el('p', { text: t('app.storageBlockedBody') }),
      ));
    }
    if (this.hostGone && !storageBlocked) {
      overlays.push(this.calloutBox(t(this.transportOnline ? 'app.signalingInterrupted' : 'app.hostEnded'), 'warn'));
    }
    if (!this.transportOnline && this.phase !== 'connecting' && !storageBlocked) {
      overlays.push(this.calloutBox(this.phase === 'paused' ? t('app.directOffline') : t('app.connectionInterrupted'), 'warn'));
    } else if (this.session && !this.wsOnline && !this.hostGone && !storageBlocked) {
      overlays.push(this.calloutBox(t('app.signalingInterrupted'), 'info'));
    }
    if (this.phase === 'connecting') {
      overlays.push(this.calloutBox(this.transportOnline ? t('app.waitingManifestGuest') : t('app.connecting'), 'info'));
    }
    this.screen(this.renderWorkspace([
      this.guestHeader(),
      this.renderGuestFilesPanel(files),
    ], overlays));
    this.updateProgressUI();
    this.player.refresh(this.previewItems());
  }

  renderClosed() {
    const files = this.visibleFiles();
    const notice = this.closedNotice;
    const overlays = notice
      ? [this.calloutBox(t(notice.textKey, notice.vars), notice.isError ? 'danger' : 'warn')]
      : [];
    this.screen(this.renderWorkspace([
      this.guestHeader(),
      this.renderGuestFilesPanel(files),
    ], overlays));
    this.updateProgressUI();
    this.player.refresh(this.previewItems());
  }

  renderTerminal() {
    const term = this.terminal || { titleKey: 'app.endedTitle', bodyKey: 'app.endedBody', vars: {}, isError: false };
    this.screen(this.renderWorkspace([
      el('div', { class: 'center-stage' },
        el('div', { class: `xp-panel complete-card${term.isError ? ' is-error' : ''}` },
          el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: term.isError ? '!' : '■' }),
          el('p', { class: 'terminal-body', text: t(term.bodyKey, term.vars) }),
          el('div', { class: 'actions actions-center' },
            el('a', { class: 'btn btn-primary', href: '/', text: t('app.backHome') }),
          ),
        ),
      ),
    ]));
  }
}
