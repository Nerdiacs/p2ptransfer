// Host controller: local file preparation, one persistent multi-client sharing
// session (re-registering its relay room after outages), per-client
// verification, and concurrent encrypted sessions.
import { el, clear } from './dom.js';
import { brandLogo } from './brand.js';
import { t, getLocale } from '../i18n/index.js';
import { formatBytes, percent } from './format.js';
import { setWindowTitle, errorText, fatalReasonKey } from './chrome.js';
import { sessionPaddingMode } from './config.js';
import { SpeedMeter, aggregateFileProgress, summarizeFiles } from './metrics.js';
import { clientNameFromPublicKey } from './client-name.js';
import { pageSlice, renderPager as buildPager, fitPageSize } from './pagination.js';
import { RelaySocket, RELAY_PROTOCOL_VERSION } from '../net/signaling.js';
import { RELAY_RETRY_LIMITS, relayRetryDelay } from '../net/retry.js';
import { SessionRecovery } from '../net/recovery.js';
import { generateIdentity, deriveConnection } from '../core/crypto.js';
import { b64uDecode, b64uEncode } from '../core/encoding.js';
import {
  MAX_FILES, MAX_FILE_BYTES, MAX_MANIFEST_BYTES, MAX_MANIFEST_REV,
  sanitizeFilename, validateManifest,
} from '../core/manifest.js';
import { SecureSession } from '../protocol/session.js';
import { PreviewPlayer } from '../preview/player.js';
import { previewAction } from '../preview/entry-actions.js';
import { KeySetupRun, renderKeySetupPanel, syncKeySetupPanel } from './key-setup.js';
import { AnalysisQueue } from './analysis-queue.js';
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
import { MAX_SIGNAL_DATA_BYTES } from '../core/limits.js';
import { receiveLink } from './route.js';
import { renderAcknowledgement } from './ack.js';
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const EDITABLE = new Set(['idle', 'waiting']);

// A relay "accepted" message is only a notification; the local host click is
// the authority that changes the pending client to accepting.
export function canStartSessionFromRelay(client) {
  return Boolean(client && client.pending && !client.session && client.status === 'accepting');
}

function createAnalysisWorker() {
  const url = __WORKER_URL__;
  const tt = globalThis.trustedTypes;
  if (tt && typeof tt.createPolicy === 'function') {
    const policy = tt.createPolicy('p2ptransfer-worker', {
      createScriptURL(value) {
        if (value === url) return value;
        throw new TypeError('blocked worker URL');
      },
    });
    return new Worker(policy.createScriptURL(url));
  }
  return new Worker(url);
}

function emptyProgress() {
  return { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: 0 };
}

function toggleSwitch({
  checked = false, disabled = false, indeterminate = false, label = '', ariaLabel = '',
  className = '', title = '', attrs = {}, onchange = () => {},
}) {
  const input = el('input', {
    type: 'checkbox', class: 'switch-input', checked: Boolean(checked), disabled,
    role: 'switch', 'aria-label': ariaLabel || label,
    ...attrs,
    onchange: (ev) => onchange(ev.target.checked),
  });
  if (indeterminate) input.indeterminate = true;
  const labelClass = `switch${className ? ` ${className}` : ''}${disabled ? ' is-disabled' : ''}${indeterminate ? ' is-mixed' : ''}`;
  return el('label', { class: labelClass, title: title || null },
    input,
    el('span', { class: 'switch-track', 'aria-hidden': 'true' }, el('span', { class: 'switch-thumb' })),
    el('span', { class: 'switch-text', text: label }),
  );
}

export class HostController {
  constructor(root, config, bg) {
    this.root = root;
    this.config = config;
    this.bg = bg;
    this.maxClients = Number.isInteger(config.maxClients) ? config.maxClients : 20;
    this.statsEnabled = config.stats === true;

    this.phase = 'disclaimer';
    this.consented = false;
    this.notice = null;
    this.terminal = null;
    this.files = [];
    this.nextKey = 1;
    this.nextFileId = 1;
    this.manifestRev = 0;
    this.sharedManifest = null;
    this.requestSeq = 0;
    this.paddingMode = sessionPaddingMode(config.paddingMode);
    this.stripDefault = true;

    this.identity = null;
    this.setupRun = null;
    this.room = null;
    this.relay = null;
    this.connGen = 0;
    this.roomAttempt = 0;
    this.roomSeq = 0;
    this.relayState = 'idle';
    this.relayTimer = 0;
    this.relayAttemptTimer = 0;
    this.relayFailures = 0;

    this.clients = new Map();
    this.pendingTokens = new Map();
    this.clientSeq = 0;
    this.sharedFiles = [];
    this.player = new PreviewPlayer();
    this.speed = new SpeedMeter();
    this.destroyed = false;
    this.dropOverlay = null;
    this.metadataWindow = null;
    this.dragDepth = 0;
    this.disclaimerDropBlocked = false;

    this.filePage = 1;
    this.clientPage = 1;
    this.filePageSize = 3;
    this.clientPageSize = 3;
    this.fileRowUnit = 0;
    this.clientRowUnit = 0;
    this.paginationFrame = 0;
    this.clientProgressFrame = 0;
    this.layoutMq = typeof matchMedia === 'function' ? matchMedia('(max-width: 1180px), (max-height: 760px), (pointer: coarse)') : null;
    this.onLayoutChange = () => {
      this.filePage = 1;
      this.clientPage = 1;
      this.render();
      this.schedulePagination();
    };
    this.onWindowResize = () => this.schedulePagination();
    this.layoutMq?.addEventListener?.('change', this.onLayoutChange);
    window.addEventListener('resize', this.onWindowResize, { passive: true });

    this.onWindowDragEnter = (ev) => this.handleWindowDragEnter(ev);
    this.onWindowDragOver = (ev) => this.handleWindowDragOver(ev);
    this.onWindowDragLeave = (ev) => this.handleWindowDragLeave(ev);
    this.onWindowDrop = (ev) => this.handleWindowDrop(ev);
    this.onWindowOnline = () => this.retryRelayNow();
    this.onVisibilityChange = () => {
      if (document.hidden) return;
      for (const c of this.clients.values()) c.recovery?.check();
    };
    window.addEventListener('dragenter', this.onWindowDragEnter);
    window.addEventListener('dragover', this.onWindowDragOver);
    window.addEventListener('dragleave', this.onWindowDragLeave);
    window.addEventListener('drop', this.onWindowDrop);
    window.addEventListener('online', this.onWindowOnline);
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    this._startAnalysisWorker();
    this.render();
    this.updateBg();
  }

  // ------------------------------------------------------------------ helpers

  _startAnalysisWorker() {
    this.worker = createAnalysisWorker();
    this.analysisQueue = new AnalysisQueue({
      worker: this.worker,
      onResult: (result) => this.onWorkerResult(result),
      onError: () => this.onWorkerCrash(),
    });
  }

  pendingFiles() {
    return this.files.filter((f) => f.status !== 'ready' || !f.shareAccepted);
  }

  acceptedClients() {
    return Array.from(this.clients.values()).filter((c) => c.accepted);
  }

  progressClients() {
    return this.acceptedClients().filter((c) => !['declined', 'ended', 'error'].includes(c.status));
  }

  hasAcceptedClients() {
    return this.acceptedClients().length > 0;
  }

  isEditable() {
    return EDITABLE.has(this.phase) && !this.terminal;
  }

  canShareMore(entry = null) {
    if (this.manifestRev >= MAX_MANIFEST_REV) return false;
    let count = 0;
    let total = 0;
    for (const f of this.files) {
      if (f !== entry && f.shareAccepted && f.status === 'ready' && f.result && f.result.blob instanceof Blob) {
        count += 1;
        total += f.result.size;
      }
    }
    if (entry) {
      const size = entry.result?.size ?? (entry.file instanceof Blob ? entry.file.size : 0);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return false;
      total += size;
    }
    return count < MAX_FILES && total <= MAX_MANIFEST_BYTES;
  }

  markShared(entry) {
    if (!entry || entry.fileId) return;
    if (this.nextFileId > 0xffffffff) throw new Error('file_id_exhausted');
    entry.fileId = this.nextFileId;
    this.nextFileId += 1;
    entry.shareAccepted = true;
  }

  clientFileTotals(c) {
    let sent = 0;
    let total = 0;
    let done = 0;
    for (const f of this.sharedFiles) {
      const fs = c.fileStates.get(f.id);
      if (!fs) continue;
      total += f.size;
      if (fs.status === 'complete' || c.status === 'complete') {
        sent += f.size;
        done += 1;
      } else {
        sent += Math.min(f.size, Number.isFinite(fs.bytes) ? Math.max(0, fs.bytes) : 0);
      }
    }
    return { sent, total, done, totalFiles: this.sharedFiles.length };
  }

  totalSize() {
    return this.sharedFiles.reduce((sum, f) => sum + f.size, 0);
  }

  totalSentBytes() {
    let total = 0;
    for (const c of this.progressClients()) total += this.clientFileTotals(c).sent;
    return total;
  }

  overallRatio() {
    const accepted = this.progressClients();
    if (!accepted.length) return 0;
    let sent = 0;
    let total = 0;
    for (const c of accepted) {
      const counts = this.clientFileTotals(c);
      total += counts.total;
      sent += counts.sent;
    }
    return total > 0 ? percent(sent, total) : 0;
  }

  fileProgressInfo(file) {
    const states = [];
    for (const c of this.progressClients()) {
      const fs = c.fileStates.get(file.id);
      if (!fs) continue;
      states.push({
        started: fs.status === 'transferring' || fs.status === 'complete' || c.status === 'complete',
        complete: fs.status === 'complete' || c.status === 'complete',
        bytes: fs.bytes || 0,
        downloading: c.status === 'transfer' && fs.status === 'transferring',
      });
    }
    return aggregateFileProgress(file.size, states);
  }

  shouldGuardExit() {
    return !this.destroyed && (this.phase === 'preparing' || this.phase === 'waiting');
  }

  shouldConfirmLeave() {
    return !this.destroyed && !this.terminal && this.phase !== 'disclaimer' && this.phase !== 'ended';
  }

  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelKeySetup();
    this.player.close(false);
    this.roomAttempt += 1;
    for (const c of this.clients.values()) {
      this.stopClientRecovery(c);
      try { c.session?.dispose(); } catch { /* ignore */ }
      c.session = null;
    }
    if (this.relay && this.relayState === 'online') {
      try { this.relay.send({ type: 'close' }); } catch { /* ignore */ }
    }
    this.dropRelay();
    window.removeEventListener('dragenter', this.onWindowDragEnter);
    window.removeEventListener('dragover', this.onWindowDragOver);
    window.removeEventListener('dragleave', this.onWindowDragLeave);
    window.removeEventListener('drop', this.onWindowDrop);
    window.removeEventListener('online', this.onWindowOnline);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('resize', this.onWindowResize);
    this.layoutMq?.removeEventListener?.('change', this.onLayoutChange);
    if (this.paginationFrame) cancelAnimationFrame(this.paginationFrame);
    if (this.clientProgressFrame) cancelAnimationFrame(this.clientProgressFrame);
    if (this.dropOverlay) {
      this.dropOverlay.remove();
      this.dropOverlay = null;
    }
    this.closeMetadataWindow(false);
    this.analysisQueue?.dispose();
    try { this.worker?.terminate(); } catch { /* ignore */ }
  }

  previewItems() {
    const out = [];
    for (const f of this.sharedFiles) {
      if (f.blob instanceof Blob) out.push({ id: f.id, name: f.name, blob: f.blob });
    }
    return out;
  }

  openPreview(fileId, trigger) {
    if (this.destroyed || !this.previewItems().some((item) => item.id === fileId)) return;
    this.player.open(this.previewItems(), fileId, {
      trigger,
      restoreFocus: () => this.root.querySelector(`[data-preview-id="${Number(fileId)}"]`),
    });
  }

  onLocaleChange() {
    this.render();
    this.updateBg();
    this.updateClientProgressUI();
    if (this.dropOverlay && !this.dropOverlay.hidden) this.updateDropOverlayText();
    this.refreshMetadataWindow();
    this.player.onLocaleChange();
  }

  isFileDrag(ev) {
    const types = ev.dataTransfer?.types;
    if (!types) return false;
    for (let i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
    return false;
  }

  ensureDropOverlay() {
    if (this.dropOverlay) return this.dropOverlay;
    this.dropOverlay = el('div', { class: 'drop-overlay', hidden: true, 'aria-hidden': 'true' },
      el('div', { class: 'drop-overlay-card' },
        el('span', { class: 'drop-icon', 'data-drop-icon': '', text: '↓' }),
        el('strong', { 'data-drop-title': '', text: '' }),
        el('span', { 'data-drop-hint': '', text: '' }),
      ),
    );
    document.body.append(this.dropOverlay);
    return this.dropOverlay;
  }

  updateDropOverlayText() {
    if (!this.dropOverlay) return;
    const blocked = this.phase === 'disclaimer';
    const card = this.dropOverlay.querySelector('.drop-overlay-card');
    const icon = this.dropOverlay.querySelector('[data-drop-icon]');
    const title = this.dropOverlay.querySelector('[data-drop-title]');
    const hint = this.dropOverlay.querySelector('[data-drop-hint]');
    card?.classList.toggle('is-blocked', blocked);
    if (icon) icon.textContent = blocked ? '!' : '↓';
    if (title) title.textContent = t(blocked ? 'app.dropBlockedTitle' : 'app.dropAnywhere');
    if (hint) hint.textContent = t(blocked ? 'app.dropBlockedHint' : 'app.dropAnywhereHint');
  }

  showDropOverlay(show) {
    const overlay = this.ensureDropOverlay();
    if (show) this.updateDropOverlayText();
    overlay.hidden = !show;
  }

  handleWindowDragEnter(ev) {
    const editable = this.isEditable();
    if (!this.isFileDrag(ev) || (!editable && this.phase !== 'disclaimer')) return;
    ev.preventDefault();
    this.dragDepth += 1;
    this.showDropOverlay(true);
  }

  handleWindowDragOver(ev) {
    if (!this.isFileDrag(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = this.isEditable() ? 'copy' : 'none';
  }

  handleWindowDragLeave(ev) {
    if (!this.isFileDrag(ev) || !this.dropOverlay || this.dropOverlay.hidden) return;
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) this.showDropOverlay(false);
  }

  handleWindowDrop(ev) {
    if (!this.isFileDrag(ev)) return;
    ev.preventDefault();
    this.dragDepth = 0;
    this.showDropOverlay(false);
    if (this.phase === 'disclaimer') {
      this.disclaimerDropBlocked = true;
      this.render();
      return;
    }
    const files = ev.dataTransfer?.files;
    if (!files?.length) return;
    if (this.isEditable()) this.addFiles(files);
  }

  // ------------------------------------------------------------- disclaimer

  continueFromDisclaimer() {
    if (this.phase !== 'disclaimer') return;
    this.consented = true;
    this.phase = 'setup';
    this.notice = null;
    this.disclaimerDropBlocked = false;
    this.startKeySetup();
  }

  // ------------------------------------------------------------- file handling

  addFiles(list) {
    if (!this.isEditable() || this.terminal) return;
    const selected = Array.from(list || []).filter((f) => f instanceof File);
    if (!selected.length) return;
    this.notice = null;
    this.filePage = Number.MAX_SAFE_INTEGER;
    for (const file of selected) {
      const entry = {
        key: this.nextKey++, file, stripMetadata: this.stripDefault, eligible: null,
        acceptOnReady: false, ack: false, shareAccepted: false,
        status: 'analyzing', requestId: 0, sourceHash: null, result: null, error: null,
      };
      this.files.push(entry);
      this.queueAnalysis(entry);
    }
    this.onFilesChanged();
  }

  removeFile(key) {
    if (!this.isEditable() || this.terminal) return;
    this.notice = null;
    if (this.metadataWindow?.entryKey === key) this.closeMetadataWindow(false);
    this.analysisQueue.cancel(key);
    this.files = this.files.filter((f) => f.key !== key);
    this.onFilesChanged();
  }

  syncSharedManifest() {
    if (this.destroyed) return;
    const source = this.files.filter((f) => f.shareAccepted && f.status === 'ready' && f.result && f.result.blob instanceof Blob);
    if (source.length > MAX_FILES) return;
    source.sort((a, b) => a.fileId - b.fileId);
    const items = source.map((entry) => ({
      id: entry.fileId, name: entry.result.name, size: entry.result.size, root: entry.result.root, blob: entry.result.blob,
    }));
    const meta = items.map(({ id, name, size, root }) => ({ id, name, size, root }));
    if (this.sharedManifest && JSON.stringify(this.sharedManifest.files) === JSON.stringify(meta)) return;
    if (this.manifestRev >= MAX_MANIFEST_REV) {
      this.notice = { key: 'app.fileLimitNotice' };
      return;
    }
    this.manifestRev += 1;
    let manifest;
    try {
      manifest = validateManifest({ t: 'manifest', rev: this.manifestRev, files: meta });
    } catch {
      this.manifestRev -= 1;
      this.notice = { key: 'app.fileLimitNotice' };
      return;
    }
    this.sharedManifest = manifest;
    this.sharedFiles = items;
    for (const c of this.clients.values()) {
      if (!c.accepted) continue;
      const next = new Map();
      for (const item of items) {
        next.set(item.id, c.fileStates.get(item.id) || { status: 'queued', bytes: 0 });
      }
      c.fileStates = next;
      const counts = this.clientFileTotals(c);
      c.progress = {
        ...c.progress, fileId: 0, size: 0, bytes: 0, totalBytes: counts.sent, totalSize: counts.total,
      };
      const hasIncomplete = items.some((item) => next.get(item.id)?.status !== 'complete');
      if (c.status === 'complete' && hasIncomplete) {
        c.status = c.transportOnline ? 'transfer' : 'connecting';
      } else if (c.status === 'connecting' && items.length > 0 && c.session?.manifestAccepted) {
        c.status = 'transfer';
      } else if (items.length === 0 && c.status === 'transfer' && c.session && !c.session.completed) {
        c.status = 'connecting';
      }
      if (c.session) {
        try {
          c.session.updateFiles(manifest, items);
        } catch {
          const session = c.session;
          this.stopClientRecovery(c);
          c.session = null;
          c.status = 'error';
          c.error = 'manifest_failed';
          c.transportOnline = false;
          try { session.dispose(); } catch { /* ignore */ }
        }
      }
    }
    this.player.refresh(this.previewItems());
  }

  globalStripState() {
    const values = [];
    for (const entry of this.files) {
      if (entry.shareAccepted || entry.eligible === false) continue;
      values.push(Boolean(entry.stripMetadata));
    }
    if (!values.length) return { checked: Boolean(this.stripDefault), indeterminate: false };
    const any = values.some(Boolean);
    const all = values.every(Boolean);
    if (any && all) return { checked: true, indeterminate: false };
    if (!any) return { checked: false, indeterminate: false };
    return { checked: false, indeterminate: true };
  }

  setGlobalStrip(checked) {
    if (!this.isEditable() || this.terminal) return;
    const value = Boolean(checked);
    this.stripDefault = value;
    this.notice = null;
    for (const entry of this.files) {
      if (entry.shareAccepted || entry.eligible === false) continue;
      if (entry.stripMetadata === value) continue;
      entry.stripMetadata = value;
      entry.acceptOnReady = false;
      this.queueAnalysis(entry);
    }
    this.onFilesChanged();
  }

  setFileStrip(entry, checked) {
    if (!this.isEditable() || this.terminal || entry.shareAccepted) return;
    if (entry.eligible !== true) return;
    const value = Boolean(checked);
    if (entry.stripMetadata === value) return;
    this.notice = null;
    entry.stripMetadata = value;
    entry.acceptOnReady = false;
    this.queueAnalysis(entry);
    this.onFilesChanged();
  }

  acceptOriginal(entry) {
    if (!this.isEditable() || this.terminal || entry.shareAccepted) return;
    if (entry.status === 'analyzing') return;
    this.notice = null;
    entry.stripMetadata = false;
    entry.acceptOnReady = true;
    this.queueAnalysis(entry);
    this.onFilesChanged();
  }

  acceptFile(entry) {
    if (!this.isEditable() || this.terminal || entry.shareAccepted) return;
    if (entry.status === 'analyzing') return;
    this.notice = null;
    if (entry.status === 'error') {
      this.acceptOriginal(entry);
      return;
    }
    if (entry.status === 'unack') {
      entry.ack = true;
      entry.status = 'ready';
    }
    if (entry.status !== 'ready') return;
    if (!this.canShareMore(entry)) {
      this.notice = { key: 'app.fileLimitNotice' };
      this.render();
      return;
    }
    this.markShared(entry);
    entry.acceptOnReady = false;
    this.onFilesChanged();
  }

  denyFile(entry) {
    this.removeFile(entry.key);
  }

  acceptAllFiles() {
    if (!this.isEditable() || this.terminal) return;
    let changed = false;
    let blocked = false;
    for (const entry of this.files) {
      if (entry.shareAccepted || entry.eligible === false) continue;
      if (entry.status === 'ready') {
        if (!this.canShareMore(entry)) { blocked = true; continue; }
        this.markShared(entry);
        changed = true;
      }
    }
    if (changed || blocked) {
      if (changed) this.notice = null;
      if (blocked) this.notice = { key: 'app.fileLimitNotice' };
      this.onFilesChanged();
    }
  }

  queueAnalysis(entry) {
    entry.requestId = ++this.requestSeq;
    entry.status = 'analyzing';
    entry.error = null;
    entry.ack = false;
    entry.result = null;
    if (!this.analysisQueue) {
      try {
        this._startAnalysisWorker();
      } catch {
        entry.status = 'error';
        entry.error = 'analysis_failed';
        entry.acceptOnReady = false;
        return;
      }
    }
    this.analysisQueue.schedule({
      requestId: entry.requestId, id: entry.key, name: entry.file.name, file: entry.file,
      strip: Boolean(entry.stripMetadata), sourceHash: entry.sourceHash,
    });
  }

  isDuplicateFile(entry) {
    return Boolean(entry.sourceHash && this.files.some((f) => f !== entry && f.sourceHash === entry.sourceHash));
  }

  onWorkerResult(res) {
    if (this.destroyed || !res || typeof res !== 'object') return;
    const entry = this.files.find((f) => f.key === res.id);
    if (!entry || entry.requestId !== res.requestId) return;
    entry.sourceHash = typeof res.sourceHash === 'string' && b64uDecode(res.sourceHash)?.length === 32
      ? res.sourceHash
      : null;
    if (this.isDuplicateFile(entry)) {
      const name = entry.result?.name || sanitizeFilename(entry.file.name);
      this.files = this.files.filter((f) => f !== entry);
      this.notice = { key: 'app.duplicateFileNotice', vars: { name } };
      this.onFilesChanged();
      return;
    }
    entry.eligible = res.eligible !== undefined ? Boolean(res.eligible) : Boolean(res.supported);
    if (!res.ok) {
      entry.status = 'error';
      entry.error = res.error || 'analysis_failed';
      entry.result = null;
      entry.acceptOnReady = false;
    } else {
      entry.result = {
        blob: res.blob, root: res.root, name: res.name, size: res.size, format: res.format,
        inspected: Boolean(res.inspected), needsAck: Boolean(res.needsAck), entries: Array.isArray(res.entries) ? res.entries : [],
        notes: Array.isArray(res.notes) ? res.notes : [], error: res.error || null, strip: Boolean(res.strip),
      };
      entry.status = res.needsAck ? 'unack' : 'ready';
      entry.ack = false;
      entry.error = null;
      if (entry.acceptOnReady && entry.status === 'ready') {
        if (this.canShareMore(entry)) this.markShared(entry);
        else this.notice = { key: 'app.fileLimitNotice' };
      }
      entry.acceptOnReady = false;
    }
    this.onFilesChanged();
  }

  onWorkerCrash() {
    const oldQueue = this.analysisQueue;
    const oldWorker = this.worker;
    this.analysisQueue = null;
    this.worker = null;
    try { oldQueue?.dispose(); } catch { /* ignore */ }
    try { oldWorker?.terminate(); } catch { /* ignore */ }
    let changed = false;
    for (const entry of this.files) {
      if (entry.status === 'analyzing') {
        entry.status = 'error';
        entry.error = 'analysis_failed';
        entry.result = null;
        entry.acceptOnReady = false;
        changed = true;
      }
    }
    if (!this.destroyed) {
      try { this._startAnalysisWorker(); } catch { /* next add retries creation */ }
    }
    if (changed) this.onFilesChanged();
  }

  onFilesChanged() {
    this.syncSharedManifest();
    this.render();
    this.updateBg();
    if (this.hasAcceptedClients()) this.updateClientProgressUI();
  }

  // ---------------------------------------------------------------- room/relay

  clearRelayTimers() {
    if (this.relayTimer) { clearTimeout(this.relayTimer); this.relayTimer = 0; }
    if (this.relayAttemptTimer) { clearTimeout(this.relayAttemptTimer); this.relayAttemptTimer = 0; }
  }

  dropRelay() {
    this.connGen += 1;
    this.clearRelayTimers();
    for (const token of this.pendingTokens.values()) token.cancelled = true;
    this.pendingTokens.clear();
    const relay = this.relay;
    this.relay = null;
    this.relayState = 'idle';
    if (relay) relay.close();
  }

  clientForRelay(id) {
    if (!this.room || typeof id !== 'string') return null;
    for (const c of this.clients.values()) {
      if (c.relayKey === this.room.key && c.id === id) return c;
    }
    return null;
  }

  clientOnCurrentRoom(c) {
    return Boolean(c && this.room && this.relayState === 'online' && c.relayKey === this.room.key);
  }

  clientRecoverySignaling(c) {
    return Boolean(c && this.clientOnCurrentRoom(c) && c.peerOnline);
  }

  stopClientRecovery(c) {
    const recovery = c?.recovery;
    if (c) c.recovery = null;
    if (recovery) recovery.dispose();
  }

  startClientRecovery(c, session) {
    this.stopClientRecovery(c);
    c.recovery = new SessionRecovery({
      signaling: this.clientRecoverySignaling(c),
      direct: c.transportOnline,
      onClose: () => this.expireClient(c, session),
    });
  }

  syncClientRecovery(c) {
    c.recovery?.setSignaling(this.clientRecoverySignaling(c));
  }

  forgetClient(c) {
    const session = c.session;
    this.stopClientRecovery(c);
    c.session = null;
    try { session?.dispose(); } catch { /* ignore */ }
    this.clients.delete(c.key);
    if (!this.hasAcceptedClients()) {
      this.speed.reset();
      this.player.close(false);
    }
    this.render();
    this.updateBg();
  }

  expireClient(c, session) {
    if (!c || this.clients.get(c.key) !== c || c.session !== session) return;
    if (this.clientOnCurrentRoom(c)) this.relay?.send({ type: 'expire', client: c.id });
    this.forgetClient(c);
  }

  sendClientDecision(roomKey, id, accept) {
    if (!this.room || this.relayState !== 'online' || this.room.key !== roomKey) return;
    this.relay?.send({ type: 'decision', client: id, accept });
  }

  cancelKeySetup() {
    const run = this.setupRun;
    this.setupRun = null;
    if (run) run.cancel();
  }

  startKeySetup() {
    if (this.destroyed || !this.consented) return;
    this.cancelKeySetup();
    this.clearRelayTimers();
    this.dropRelay();
    this.roomAttempt += 1;
    this.relayState = 'idle';
    this.relayFailures = 0;
    this.identity = null;
    this.room = null;
    this.phase = 'setup';
    this.notice = null;
    const run = new KeySetupRun({ onTick: (state) => this.onKeySetupState(state) });
    this.setupRun = run;
    this.render();
    this.updateBg();
    const task = run.run(async () => {
      const identity = await generateIdentity();
      if (this.destroyed || this.setupRun !== run || this.phase !== 'setup') return null;
      // Key generation is the only gate on opening the room. The setup visual
      // is not given artificial animation time.
      this.setupRun = null;
      this.identity = identity;
      this.createRoom();
      return identity;
    });
    void task.catch(() => {
      if (this.destroyed || this.setupRun !== run || this.phase !== 'setup') return;
      this.setupRun = null;
      this.relayState = 'idle';
      this.phase = 'idle';
      this.notice = { key: 'app.roomError' };
      this.render();
      this.updateBg();
    });
  }

  onKeySetupState(state) {
    if (this.destroyed || this.phase !== 'setup') return;
    syncKeySetupPanel(this.root, state);
  }

  createRoom() {
    if (this.destroyed || !this.consented) return;
    if (!this.identity) {
      this.startKeySetup();
      return;
    }
    const attempt = ++this.roomAttempt;
    this.clearRelayTimers();
    this.dropRelay();
    this.relayState = 'connecting';
    this.relayFailures = 0;
    this.room = null;
    this.phase = 'preparing';
    this.notice = null;
    this.render();
    this.updateBg();
    this.openRoomRelay(attempt);
  }

  openRoomRelay(attempt) {
    if (this.destroyed || attempt !== this.roomAttempt) return;
    this.clearRelayTimers();
    const gen = ++this.connGen;
    if (this.relayState !== 'retrying') this.relayState = 'connecting';
    const relay = new RelaySocket({
      onOpen: () => {
        if (gen !== this.connGen || attempt !== this.roomAttempt) return;
        relay.send({ type: 'create', v: RELAY_PROTOCOL_VERSION });
      },
      onMessage: (msg) => {
        if (gen !== this.connGen || attempt !== this.roomAttempt) return;
        this.handleRelayMessage(msg, gen);
      },
      onClose: () => {
        if (gen !== this.connGen || attempt !== this.roomAttempt) return;
        this.relayFailed(gen);
      },
    });
    this.relay = relay;
    this.relayAttemptTimer = setTimeout(() => {
      this.relayAttemptTimer = 0;
      if (gen !== this.connGen || attempt !== this.roomAttempt) return;
      this.relayFailed(gen);
    }, RELAY_RETRY_LIMITS.attemptTimeoutMs);
    relay.connect();
  }

  relayFailed(gen) {
    if (gen !== this.connGen) return;
    this.dropRelay();
    this.handleRelayLost();
  }

  handleRelayLost() {
    if (this.destroyed || this.phase === 'ended') return;
    this.room = null;
    // A closed room never shares its ephemeral host identity with a
    // replacement room. Existing direct sessions keep their derived keys.
    this.identity = null;
    for (const [key, c] of this.clients) {
      if (c.pending) {
        this.clients.delete(key);
        continue;
      }
      c.peerOnline = false;
      c.session?.noteSignal(false, false);
      this.stopClientRecovery(c);
      if (c.session && !c.transportOnline) this.expireClient(c, c.session);
    }
    if (this.phase === 'preparing' || this.phase === 'waiting') {
      this.scheduleRelayRetry();
    }
    this.render();
    this.updateBg();
  }

  scheduleRelayRetry(immediate = false) {
    if (this.destroyed || (this.phase !== 'preparing' && this.phase !== 'waiting')) return;
    this.clearRelayTimers();
    this.relayState = 'retrying';
    const delay = immediate ? 0 : relayRetryDelay(++this.relayFailures);
    const attempt = this.roomAttempt;
    this.relayTimer = setTimeout(() => {
      this.relayTimer = 0;
      void this.openFreshRoomRelay(attempt);
    }, delay);
  }

  async openFreshRoomRelay(attempt) {
    if (this.destroyed || attempt !== this.roomAttempt || !['preparing', 'waiting'].includes(this.phase)) return;
    let identity = this.identity;
    if (!identity) {
      try {
        identity = await generateIdentity();
      } catch {
        if (!this.destroyed && attempt === this.roomAttempt) this.scheduleRelayRetry();
        return;
      }
    }
    if (this.destroyed || attempt !== this.roomAttempt || !['preparing', 'waiting'].includes(this.phase)) return;
    this.identity = identity;
    this.openRoomRelay(attempt);
  }

  retryRelayNow() {
    if (this.destroyed || this.relayState !== 'retrying' || !this.relayTimer) return;
    this.scheduleRelayRetry(true);
  }

  handleRelayMessage(msg, gen) {
    if (this.destroyed) return;
    switch (msg.type) {
      case 'created': {
        if ((this.phase !== 'preparing' && this.phase !== 'waiting') || !this.identity || typeof msg.room !== 'string' || !ID_RE.test(msg.room)) return;
        this.clearRelayTimers();
        const link = receiveLink(location.origin, msg.room, b64uEncode(this.identity.publicKeyRaw));
        this.roomSeq += 1;
        this.room = { id: msg.room, link, key: this.roomSeq };
        this.relayState = 'online';
        this.relayFailures = 0;
        this.phase = 'waiting';
        this.notice = null;
        this.render();
        this.updateBg();
        return;
      }
      case 'request': {
        if (this.phase !== 'waiting' || !this.room) return;
        if (typeof msg.client !== 'string' || !ID_RE.test(msg.client)) return;
        const room = this.room;
        void this.addPendingClient(msg.client, msg.pub, room.key, room.id);
        return;
      }
      case 'accepted': {
        if (typeof msg.client !== 'string') return;
        const c = this.clientForRelay(msg.client);
        // Only a decision made locally by the host may start a session. A
        // malicious or confused relay must not auto-accept a pending guest.
        if (canStartSessionFromRelay(c)) this.startClientSession(c);
        return;
      }
      case 'request_closed': {
        if (typeof msg.client !== 'string') return;
        const token = this.pendingTokens.get(msg.client);
        if (token && token.roomKey === this.room?.key) {
          token.cancelled = true;
          this.pendingTokens.delete(msg.client);
        }
        const c = this.clientForRelay(msg.client);
        if (c && c.pending) {
          this.clients.delete(c.key);
          this.render();
          this.updateBg();
        }
        return;
      }
      case 'signal': {
        const c = typeof msg.client === 'string' ? this.clientForRelay(msg.client) : null;
        if (!c) return;
        recordInboundSignalFrame(c.signalingDiagnostics);
        if (typeof msg.data !== 'string' || msg.data.length === 0) {
          recordInboundSignalDropped(c.signalingDiagnostics, msg.data?.length > MAX_SIGNAL_DATA_BYTES ? 'oversized' : 'malformedOuter');
          return;
        }
        if (msg.data.length > MAX_SIGNAL_DATA_BYTES) {
          recordInboundSignalDropped(c.signalingDiagnostics, 'oversized');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(msg.data);
        } catch {
          recordInboundSignalDropped(c.signalingDiagnostics, 'parseFailed');
          return;
        }
        const type = signalTypeFromParsed(parsed);
        recordInboundSignalParsed(c.signalingDiagnostics, type);
        if (type === 'other') {
          recordInboundSignalDropped(c.signalingDiagnostics, 'invalidType');
          return;
        }
        if (!c.session) {
          recordInboundSignalDropped(c.signalingDiagnostics, 'noSession');
          return;
        }
        c.session.handleSignal(parsed);
        return;
      }
      case 'peer_online':
      case 'peer_offline': {
        if (typeof msg.client !== 'string') return;
        const c = this.clientForRelay(msg.client);
        if (!c?.accepted) return;
        c.peerOnline = msg.type === 'peer_online';
        c.session?.noteSignal(this.clientOnCurrentRoom(c), c.peerOnline);
        this.syncClientRecovery(c);
        this.render();
        this.updateBg();
        return;
      }
      case 'error': {
        const c = typeof msg.client === 'string' ? this.clientForRelay(msg.client) : null;
        if (c) recordRelayError(c.signalingDiagnostics, msg.code);
        if (msg.code !== 'peer_offline' || !c) return;
        c.peerOnline = false;
        c.session?.noteSignal(this.clientOnCurrentRoom(c), false);
        this.syncClientRecovery(c);
        return;
      }
      case 'closed':
        this.relayFailed(gen);
        return;
      default:
        return;
    }
  }

  cancelSharing() {
    if (this.hasAcceptedClients()) return;
    this.roomAttempt += 1;
    this.clients.clear();
    this.dropRelay();
    this.relayFailures = 0;
    this.identity = null;
    this.room = null;
    this.phase = 'idle';
    this.notice = null;
    this.render();
    this.updateBg();
  }

  async addPendingClient(id, pubText, roomKey, roomId) {
    if (!this.room || this.room.key !== roomKey || this.clientForRelay(id)) return;
    if (this.pendingTokens.has(id)) return;
    const rejectPending = () => this.sendClientDecision(roomKey, id, false);
    if (typeof pubText !== 'string' || pubText.length === 0 || pubText.length > 100) {
      rejectPending();
      return;
    }
    const guestPub = b64uDecode(pubText);
    if (!guestPub || guestPub.length !== 65 || guestPub[0] !== 0x04) {
      rejectPending();
      return;
    }
    if (this.clients.size + this.pendingTokens.size >= this.maxClients) {
      rejectPending();
      return;
    }
    const token = { roomKey, cancelled: false };
    this.pendingTokens.set(id, token);
    let connection;
    try {
      connection = await deriveConnection({
        privateKey: this.identity.privateKey, hostPubRaw: this.identity.publicKeyRaw, guestPubRaw: guestPub,
        roomId, role: 'h',
      });
    } catch {
      if (!token.cancelled && this.pendingTokens.get(id) === token) {
        this.pendingTokens.delete(id);
        rejectPending();
      }
      return;
    }
    if (token.cancelled || this.pendingTokens.get(id) !== token) return;
    if (this.destroyed || !this.room || this.room.key !== roomKey || this.clientForRelay(id)) {
      this.pendingTokens.delete(id);
      return;
    }
    if (this.clients.size >= this.maxClients) {
      this.pendingTokens.delete(id);
      rejectPending();
      return;
    }
    this.pendingTokens.delete(id);
    this.clientSeq += 1;
    const key = `client-${this.clientSeq}`;
    const c = {
      key, id, relayKey: roomKey, name: clientNameFromPublicKey(guestPub), pub: guestPub, connection, sas: connection.sas,
      accepted: false, pending: true, status: 'pending', peerOnline: true, transportOnline: false,
      connectionPath: 'checking', connectionProgress: { phase: 'signaling', attempt: 0, initiator: 'h' },
      connectionFailure: null, signalingDiagnostics: createSignalingDiagnostics(),
      session: null, recovery: null, progress: emptyProgress(), fileStates: new Map(), error: null, statsReported: false,
    };
    this.clients.set(key, c);
    this.clientPage = Number.MAX_SAFE_INTEGER;
    this.notice = null;
    this.render();
    this.updateBg();
  }

  acceptClient(key) {
    const c = this.clients.get(key);
    if (!c || !c.pending || c.status === 'accepting' || !this.clientOnCurrentRoom(c)) return;
    if (this.clients.size > this.maxClients) return;
    c.status = 'accepting';
    this.sendClientDecision(c.relayKey, c.id, true);
    this.render();
  }

  denyClient(key) {
    const c = this.clients.get(key);
    if (!c || !c.pending || c.status === 'accepting') return;
    if (this.clientOnCurrentRoom(c)) this.sendClientDecision(c.relayKey, c.id, false);
    this.clients.delete(key);
    this.render();
    this.updateBg();
  }

  removeClient(key) {
    const c = this.clients.get(key);
    if (!c) return;
    if (c.accepted && !window.confirm(t('app.confirmRemoveClient'))) return;
    if (this.clientOnCurrentRoom(c)) this.relay?.send({ type: 'remove', client: c.id });
    this.forgetClient(c);
  }

  sendClientSignal(c, data) {
    const type = signalTypeFromData(data);
    if (!this.clientOnCurrentRoom(c)) {
      recordOutboundSignal(c.signalingDiagnostics, type, false);
      return false;
    }
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_SIGNAL_DATA_BYTES) {
      recordOutboundSignal(c.signalingDiagnostics, type, false);
      return false;
    }
    const ok = Boolean(this.relay?.send({ type: 'signal', client: c.id, data }));
    recordOutboundSignal(c.signalingDiagnostics, type, ok);
    return ok;
  }

  startClientSession(c) {
    if (!c || c.session) return;
    this.syncSharedManifest();
    const items = this.sharedFiles;
    if (!this.sharedManifest) {
      c.status = 'error';
      c.error = 'session_failed';
      this.render();
      return;
    }
    let session;
    try {
      session = new SecureSession({
        role: 'h', connection: c.connection, iceServers: this.config.iceServers,
        signalingDiagnostics: c.signalingDiagnostics,
        sendSignal: (data) => this.sendClientSignal(c, data),
        onEvent: (type, detail) => this.onClientEvent(c, type, detail),
        files: items, revision: this.manifestRev, paddingMode: this.paddingMode,
      });
    } catch {
      c.status = 'error';
      c.error = 'session_failed';
      this.render();
      return;
    }
    c.session = session;
    c.accepted = true;
    c.pending = false;
    c.status = 'connecting';
    c.peerOnline = true;
    c.transportOnline = false;
    c.connectionPath = 'checking';
    c.connectionProgress = { phase: 'signaling', attempt: 0, initiator: 'h' };
    c.connectionFailure = null;
    const total = items.reduce((sum, f) => sum + f.size, 0);
    c.fileStates = new Map(items.map((f) => [f.id, { status: 'queued', bytes: 0 }]));
    c.progress = { fileId: 0, bytes: 0, size: 0, totalBytes: 0, totalSize: total };
    this.notice = null;
    this.startClientRecovery(c, session);
    this.render();
    this.updateBg();
    session.noteSignal(this.clientOnCurrentRoom(c), true);
  }

  onClientEvent(c, type, detail = {}) {
    if (!this.destroyed) {
      if (type === 'connection-progress') logConnectionEvent({ kind: 'progress', role: 'h', ...detail });
      else if (type === 'connection-trace') logConnectionEvent({ kind: 'trace', role: 'h', ...detail });
      else if (type === 'connection-failure') logConnectionEvent({ kind: 'failed', role: 'h', ...detail });
      else if (type === 'connection-connected') logConnectionEvent({ kind: 'connected', role: 'h', ...detail });
    }
    if (this.destroyed || !this.clients.has(c.key)) return;
    switch (type) {
      case 'transport':
        c.transportOnline = detail.state === 'online';
        if (c.transportOnline) c.connectionFailure = null;
        if (!c.transportOnline && !this.clientOnCurrentRoom(c) && c.session) {
          this.expireClient(c, c.session);
          return;
        }
        c.recovery?.setDirect(c.transportOnline);
        if (this.clients.get(c.key) !== c || !c.session) return;
        if (this.phase !== 'ended') {
          this.render();
          this.updateBg();
        }
        return;
      case 'connection-progress':
        c.connectionProgress = {
          phase: normalizeConnectionPhase(detail?.phase),
          attempt: Number.isInteger(detail?.attempt) ? detail.attempt : 0,
          initiator: detail?.initiator === 'g' ? 'g' : 'h',
        };
        if (c.connectionProgress.phase !== 'retrying') c.connectionFailure = null;
        if (this.phase !== 'ended') this.updateClientProgressUI();
        return;
      case 'connection-failure':
        c.connectionFailure = normalizeConnectionFailure(detail?.reason);
        if (this.phase !== 'ended') this.updateClientProgressUI();
        return;
      case 'connection-connected':
        return;
      case 'connection-path':
        c.connectionPath = normalizeConnectionPath(detail?.state);
        if (this.phase !== 'ended') this.updateClientProgressUI();
        return;
      case 'manifest-accepted':
        c.status = 'connecting';
        for (const [id, st] of c.fileStates) {
          if (st.status !== 'complete') c.fileStates.set(id, { status: 'queued', bytes: 0 });
        }
        this.render();
        this.updateBg();
        return;
      case 'file-requested':
        if (c.status !== 'paused' && c.status !== 'complete') c.status = 'transfer';
        this.render();
        this.updateBg();
        return;
      case 'transfer-idle':
        if (c.status === 'transfer') c.status = 'connecting';
        this.render();
        this.updateBg();
        return;
      case 'progress':
        c.progress = detail;
        {
          const fs = c.fileStates.get(detail.fileId);
          if (fs && fs.status !== 'complete') {
            fs.bytes = detail.bytes;
            fs.status = 'transferring';
          }
        }
        this.speed.sample(this.totalSentBytes(), nowMs());
        this.scheduleClientProgressUI();
        return;
      case 'file-complete': {
        const file = this.sharedFiles.find((f) => f.id === detail.fileId);
        const fs = c.fileStates.get(detail.fileId);
        if (fs) { fs.status = 'complete'; fs.bytes = file ? file.size : 0; }
        this.speed.sample(this.totalSentBytes(), nowMs());
        this.scheduleClientProgressUI();
        return;
      }
      case 'paused':
        c.status = 'paused';
        this.render();
        this.updateBg();
        return;
      case 'resumed':
        c.status = 'transfer';
        this.render();
        this.updateBg();
        return;
      case 'complete':
        c.status = 'complete';
        for (const f of c.fileStates.keys()) c.fileStates.set(f, { status: 'complete', bytes: this.sharedFiles.find((x) => x.id === f)?.size || 0 });
        if (this.statsEnabled && !c.statsReported && this.clientOnCurrentRoom(c) && this.relay?.send({ type: 'complete', client: c.id })) {
          c.statsReported = true;
        }
        this.render();
        this.updateBg();
        return;
      case 'peer-declined':
        this.stopClientRecovery(c);
        c.status = 'declined';
        c.session = null;
        c.transportOnline = false;
        this.render();
        this.updateBg();
        return;
      case 'peer-ended':
        this.stopClientRecovery(c);
        c.status = 'ended';
        c.session = null;
        c.transportOnline = false;
        this.render();
        this.updateBg();
        return;
      case 'peer-aborted':
        this.stopClientRecovery(c);
        c.status = 'error';
        c.error = detail.code || 'peer_aborted';
        c.session = null;
        c.transportOnline = false;
        this.render();
        this.updateBg();
        return;
      case 'fatal':
        this.stopClientRecovery(c);
        c.status = 'error';
        c.error = detail.code || 'fatal';
        c.session = null;
        c.transportOnline = false;
        this.render();
        this.updateBg();
        return;
      default:
        return;
    }
  }

  canPauseClient(c) {
    return Boolean(c && c.accepted && c.session && c.transportOnline && c.status === 'transfer');
  }

  canResumeClient(c) {
    return Boolean(c && c.accepted && c.session && c.transportOnline && c.status === 'paused');
  }

  pausableClients() {
    return this.progressClients().filter((c) => this.canPauseClient(c));
  }

  resumableClients() {
    return this.progressClients().filter((c) => this.canResumeClient(c));
  }

  globalPauseState() {
    const pausable = this.pausableClients();
    const resumable = this.resumableClients();
    const anyPaused = this.progressClients().some((c) => c.status === 'paused');
    if (pausable.length) return { labelKey: 'app.pauseAll', disabled: false };
    if (resumable.length) return { labelKey: 'app.resumeAll', disabled: false };
    return { labelKey: anyPaused ? 'app.resumeAll' : 'app.pauseAll', disabled: true };
  }

  toggleAllPause() {
    if (this.pausableClients().length) this.pauseAll();
    else if (this.resumableClients().length) this.resumeAll();
  }

  toggleClientPause(key) {
    const c = this.clients.get(key);
    if (!c) return;
    if (c.status === 'paused') {
      if (this.canResumeClient(c)) c.session.resume();
    } else if (this.canPauseClient(c)) {
      c.session.pause();
    }
    this.render();
  }

  pauseAll() {
    for (const c of this.pausableClients()) c.session.pause();
  }

  resumeAll() {
    for (const c of this.resumableClients()) c.session.resume();
    this.render();
  }

  async endSession() {
    if (this.phase === 'ended') return;
    if (!window.confirm(t('app.confirmEnd'))) return;
    const sessions = [];
    for (const c of this.clients.values()) {
      this.stopClientRecovery(c);
      if (c.session) sessions.push(c.session);
      c.session = null;
    }
    // Give graceful `bye` controls a chance to cross healthy direct transports
    // before the relay teardown and local socket close.
    await Promise.allSettled(sessions.map((session) => session.end()));
    if (this.relay && this.relayState === 'online') {
      try { this.relay.send({ type: 'close' }); } catch { /* ignore */ }
    }
    this.dropRelay();
    this.roomAttempt += 1;
    this.relayFailures = 0;
    this.clients.clear();
    this.room = null;
    this.identity = null;
    this.sharedManifest = null;
    this.sharedFiles = [];
    this.speed.reset();
    this.player.close(false);
    this.phase = 'ended';
    this.terminal = { titleKey: 'app.endedTitle', bodyKey: 'app.endedBody', isError: false };
    this.notice = null;
    this.render();
    this.updateBg();
  }

  // -------------------------------------------------------------- progress/bg

  clientRatio(c) {
    if (c.status === 'complete') return 1;
    const counts = this.clientFileTotals(c);
    return counts.total > 0 ? percent(counts.sent, counts.total) : 0;
  }

  clientSynced(c) {
    const counts = this.clientFileTotals(c);
    return { done: counts.done, total: counts.totalFiles };
  }

  clientProgressText(c) {
    if (this.sharedFiles.length === 0 && ['connecting', 'transfer', 'paused'].includes(c.status)) {
      return t('app.waitingFilesTitle');
    }
    return t('app.clientSynced', this.clientSynced(c));
  }

  acceptedSummary() {
    const summary = summarizeFiles(this.files.map((f) => ({ name: f.result?.name || f.file.name, size: f.result?.size ?? f.file.size })));
    return summary;
  }

  updateBg() {
    const accepted = this.progressClients();
    const summary = this.hasAcceptedClients() ? summarizeFiles(this.sharedFiles) : this.acceptedSummary();
    let mode = 'idle';
    if (this.phase === 'setup' || this.phase === 'preparing') mode = 'connecting';
    else if (this.phase === 'waiting') {
      const remaining = accepted.filter((c) => c.status !== 'complete');
      if (accepted.length) {
        if (accepted.every((c) => c.status === 'complete')) mode = 'complete';
        else if (accepted.some((c) => c.status === 'error')) mode = 'error';
        else if (accepted.some((c) => c.status === 'transfer')) mode = 'transferring';
        else if (remaining.length && remaining.every((c) => c.status === 'paused')) mode = 'paused';
        else if (accepted.some((c) => c.status === 'connecting')) mode = 'connecting';
        else mode = 'verifying';
      } else if (Array.from(this.clients.values()).some((c) => c.pending)) mode = 'verifying';
      else if (this.relayState === 'retrying') mode = 'connecting';
      else if (this.room) mode = 'waiting';
    } else if (this.phase === 'ended' && this.terminal?.isError) mode = 'error';
    const active = accepted.filter((c) => ['transfer', 'connecting', 'paused'].includes(c.status) && (c.transportOnline || c.peerOnline !== false)).length;
    if (!accepted.some((c) => c.status === 'transfer' || c.status === 'connecting')) this.speed.reset();
    this.bg.set({
      mode,
      progress: accepted.length ? this.overallRatio() : 0,
      files: summary.count,
      bytes: summary.totalBytes,
      typeMix: summary.typeMix,
      clients: active,
      speed: this.speed.rate,
    });
  }

  scheduleClientProgressUI() {
    if (this.destroyed || this.clientProgressFrame) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.updateClientProgressUI();
      return;
    }
    this.clientProgressFrame = requestAnimationFrame(() => {
      this.clientProgressFrame = 0;
      this.updateClientProgressUI();
    });
  }

  updateClientProgressUI() {
    if (this.destroyed) return;
    const accepted = this.acceptedClients();
    for (const c of accepted) {
      const text = this.root.querySelector(`[data-client-progress="${c.key}"]`);
      if (text) {
        const synced = this.clientProgressText(c);
        text.textContent = synced;
        text.title = synced;
      }
      const bar = this.root.querySelector(`[data-client-bar="${c.key}"]`);
      if (bar) bar.value = this.clientRatio(c);
      const path = this.root.querySelector(`[data-client-path="${c.key}"]`);
      if (path) {
        const view = this.clientConnectionView(c);
        path.className = `connection-path path-${view.state}`;
        const label = path.querySelector('.connection-path-text');
        if (label) label.textContent = t(view.key);
      }
      const detail = this.root.querySelector(`[data-client-connection-detail="${c.key}"]`);
      if (detail) {
        const detailKey = this.clientConnectionDetailKey(c);
        detail.textContent = detailKey ? t(detailKey) : '';
        detail.hidden = !detailKey;
      }
    }
    for (const f of this.sharedFiles) {
      const info = this.fileProgressInfo(f);
      const bar = this.root.querySelector(`[data-transfer-bar="${f.id}"]`);
      if (bar) bar.value = String(info.ratio);
      const row = this.root.querySelector(`[data-transfer-id="${f.id}"]`);
      if (row) row.classList.toggle('is-complete', info.total > 0 && info.done === info.total);
    }
    this.updateBg();
  }

  // ----------------------------------------------------------------- rendering

  calloutBox(text, kind = 'info') {
    return el('div', { class: `callout callout-${kind}`, role: kind === 'danger' ? 'alert' : 'status' }, text);
  }

  windowTitleKey() {
    if (this.phase === 'disclaimer') return 'app.ackTitle';
    if (this.phase === 'ended') return this.terminal?.titleKey || 'app.endedTitle';
    if (this.phase === 'waiting' && this.hasAcceptedClients()) {
      const clients = this.progressClients();
      return clients.length > 0 && clients.every((c) => c.status === 'complete') ? 'app.completeHostTitle' : 'app.transferTitle';
    }
    return 'app.titleHost';
  }

  updateWindowTitle() {
    setWindowTitle(t(this.windowTitleKey()));
  }

  screen(...children) {
    clear(this.root);
    const lead = this.phase === 'disclaimer' ? [] : [el('h1', { class: 'sr-only', text: t(this.windowTitleKey()) })];
    this.root.append(el('div', { class: 'screen host-screen' }, ...lead, ...children));
  }

  isCompactLayout() {
    return Boolean(this.layoutMq?.matches);
  }

  slicePage(items, kind) {
    const size = kind === 'file' ? this.filePageSize : this.clientPageSize;
    const raw = kind === 'file' ? this.filePage : this.clientPage;
    const result = pageSlice(items, size, raw, this.isCompactLayout());
    if (kind === 'file') this.filePage = result.page;
    else this.clientPage = result.page;
    return result;
  }

  renderPager(kind, page, pages) {
    if (this.isCompactLayout()) return null;
    return buildPager(page, pages, `${kind}Pager`, (next) => this.setPage(kind, next));
  }

  setPage(kind, page) {
    if (kind === 'file') this.filePage = Math.max(1, page);
    else this.clientPage = Math.max(1, page);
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
    const fileViewport = this.root.querySelector('[data-file-viewport]');
    const clientViewport = this.root.querySelector('[data-client-viewport]');
    if (!fileViewport && !clientViewport) return;
    let changed = false;
    const fileFit = fitPageSize(fileViewport, '.file-row', this.fileRowUnit, this.filePageSize);
    const clientFit = fitPageSize(clientViewport, '.client-row', this.clientRowUnit, this.clientPageSize);
    if (fileFit.unit !== this.fileRowUnit) { this.fileRowUnit = fileFit.unit; changed = true; }
    if (fileFit.size !== this.filePageSize) { this.filePageSize = fileFit.size; changed = true; }
    if (clientFit.unit !== this.clientRowUnit) { this.clientRowUnit = clientFit.unit; changed = true; }
    if (clientFit.size !== this.clientPageSize) { this.clientPageSize = clientFit.size; changed = true; }
    if (changed) this.render();
  }

  render() {
    if (this.destroyed) return;
    switch (this.phase) {
      case 'disclaimer': this.renderDisclaimer(); break;
      case 'setup': this.renderSetup(); break;
      case 'idle': this.renderIdle(); break;
      case 'preparing': this.renderPreparing(); break;
      case 'waiting':
        if (this.hasAcceptedClients()) this.renderSession();
        else this.renderWaiting();
        break;
      case 'ended': this.renderTerminal(); break;
      default: this.renderIdle();
    }
    this.updateWindowTitle();
    this.schedulePagination();
  }

  renderWorkspace(mainChildren, overlays = []) {
    const nodes = Array.isArray(mainChildren) ? mainChildren : [mainChildren];
    return el('div', { class: 'host-layout' },
      overlays.filter(Boolean).map((node) => el('div', { class: 'host-toast' }, node)),
      el('div', { class: 'host-main' }, ...nodes),
      this.renderClientPanel(),
    );
  }

  renderHostStream() {
    return [
      this.renderLinkSlot(),
      this.renderActionSlot(),
      this.renderFilesPanel(),
    ];
  }

  noticeOverlay() {
    return this.notice ? this.calloutBox(t(this.notice.key, this.notice.vars), 'warn') : null;
  }

  renderDisclaimer() {
    this.screen(renderAcknowledgement({
      titleKey: 'app.disclaimerTitle',
      subtitleKey: 'app.disclaimerSub',
      notices: [
        ['app.disclaimerFilesTitle', 'app.disclaimerFiles'],
        ['app.disclaimerServerTitle', 'app.disclaimerServer'],
        ['app.disclaimerIpTitle', 'app.disclaimerIp'],
        ['app.disclaimerLinkTitle', 'app.disclaimerLink'],
      ],
      actions: [
        el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
        el('button', { type: 'button', class: 'btn btn-primary', text: t('app.disclaimerContinue'), onclick: () => this.continueFromDisclaimer() }),
      ],
      footer: this.disclaimerDropBlocked
        ? el('div', { class: 'callout callout-warn disclaimer-drop-warning', role: 'status' },
          el('strong', { text: t('app.dropBlockedTitle') }),
          el('p', { text: t('app.dropBlockedHint') }),
        )
        : null,
    }));
  }

  renderSetup() {
    this.screen(el('div', { class: 'setup-stage' }, renderKeySetupPanel(this.setupRun?.state)));
  }

  renderPreparing() {
    this.screen(this.renderWorkspace(this.renderHostStream(), [this.noticeOverlay()]));
  }

  renderIdle() {
    this.screen(this.renderWorkspace(this.renderHostStream(), [this.noticeOverlay()]));
  }

  renderWaiting() {
    this.screen(this.renderWorkspace(this.renderHostStream(), [this.noticeOverlay()]));
  }

  renderSession() {
    this.screen(this.renderWorkspace(this.renderHostStream(), [this.noticeOverlay()]));
    this.updateClientProgressUI();
    this.player.refresh(this.previewItems());
  }

  renderTerminal() {
    const term = this.terminal || { titleKey: 'app.endedTitle', bodyKey: 'app.endedBody', isError: false };
    this.screen(
      el('div', { class: 'center-stage' },
        el('div', { class: `xp-panel complete-card${term.isError ? ' is-error' : ''}` },
          el('span', { class: 'complete-mark', 'aria-hidden': 'true', text: term.isError ? '!' : '✓' }),
          el('p', { class: 'terminal-body', text: t(term.bodyKey, term.vars || {}) }),
          el('div', { class: 'actions actions-center' },
            el('a', { class: 'btn btn-primary', href: '/send', text: t('app.newTransfer') }),
            el('a', { class: 'btn btn-ghost', href: '/', text: t('app.backHome') }),
          ),
        ),
      ),
    );
  }

  renderLinkSlot() {
    const active = Boolean(this.room && this.relayState === 'online');
    const lost = this.relayState === 'retrying';
    const preparing = this.phase === 'preparing' && !lost;
    const panel = el('div', { class: 'xp-panel link-panel link-slot' },
      el('div', { class: 'panel-head' },
        el('div', {},
          el('h2', { text: t('app.linkTitle') }),
          el('p', { class: 'muted', title: t('app.linkHint', { max: this.maxClients }), text: t('app.linkHint', { max: this.maxClients }) }),
        ),
      ),
    );
    if (active) {
      const input = el('input', { id: 'link-input', class: 'link-input', type: 'text', readonly: '', value: this.room.link, 'aria-label': t('app.linkTitle') });
      const copyBtn = el('button', { type: 'button', class: 'btn btn-primary', text: t('app.copyLink'), onclick: () => this.copyLink(input, copyBtn) });
      panel.append(el('div', { class: 'link-row' }, input, copyBtn));
    } else if (lost) {
      const message = t('app.roomOffline');
      panel.append(el('div', { class: 'link-offline', role: 'status', 'aria-live': 'polite', title: message },
        el('span', { class: 'link-offline-mark', 'aria-hidden': 'true', text: '!' }),
        el('span', { text: message }),
      ));
    } else if (preparing) {
      panel.append(el('div', { class: 'link-placeholder' },
        el('span', { class: 'spinner spinner-small', 'aria-hidden': 'true' }),
        el('span', { text: t('app.preparingBody') }),
      ));
    } else {
      panel.append(el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'btn btn-primary', text: t('app.retryLink'), onclick: () => void this.createRoom() }),
      ));
    }
    return panel;
  }

  renderActionSlot() {
    const slot = el('div', { class: 'action-slot' });
    if (this.hasAcceptedClients()) {
      const pauseState = this.globalPauseState();
      slot.append(el('div', { class: 'xp-panel action-bar' },
        el('div', { class: 'action-buttons' },
          this.renderAddFilesButton(),
          el('button', {
            type: 'button', class: 'btn btn-ghost btn-small', text: t(pauseState.labelKey),
            disabled: pauseState.disabled, onclick: () => this.toggleAllPause(),
          }),
          el('button', { type: 'button', class: 'btn btn-danger btn-small', text: t('app.endTransfer'), onclick: () => this.endSession() }),
        ),
      ));
      return slot;
    }
    if (this.phase === 'preparing') {
      slot.append(el('div', { class: 'xp-panel action-bar action-preparing' },
        el('div', { class: 'field-inline' },
          el('span', { class: 'spinner spinner-small', 'aria-hidden': 'true' }),
          el('span', { text: t('app.preparingTitle') }),
        ),
        el('div', { class: 'action-buttons' },
          el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.cancel'), onclick: () => this.cancelSharing() }),
        ),
      ));
      return slot;
    }
    slot.append(this.renderDropzone());
    return slot;
  }

  createFileInput() {
    const input = el('input', { type: 'file', multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
    input.addEventListener('change', () => {
      this.addFiles(input.files);
      input.value = '';
    });
    return input;
  }

  renderAddFilesButton() {
    const input = this.createFileInput();
    const button = el('button', { type: 'button', class: 'btn btn-primary btn-small', text: t('app.addFiles'), onclick: () => input.click() });
    return el('span', { class: 'add-files-control' }, button, input);
  }

  renderDropzone() {
    const input = this.createFileInput();
    const chooseBtn = el('button', { type: 'button', class: 'btn btn-primary btn-small', text: t('app.chooseFiles') });
    const dropzone = el('div', { class: 'dropzone', role: 'button', tabindex: '0', 'aria-label': t('app.chooseFiles') },
      el('div', { class: 'drop-icon', 'aria-hidden': 'true', text: '↑' }),
      el('div', { class: 'drop-copy' },
        el('strong', { text: t('app.startTitle') }),
        el('span', { text: t('app.startBody') }),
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
    return dropzone;
  }

  renderFilesPanel() {
    const panel = el('section', { class: 'xp-panel files-panel' });
    const pending = this.pendingFiles();
    const active = this.hasAcceptedClients();
    const canAcceptSome = pending.some((f) => f.status === 'ready' && f.eligible !== false && !f.shareAccepted && this.canShareMore(f));
    const globalStrip = this.globalStripState();
    const hint = active ? t('app.filesLiveHint') : pending.length ? t('app.confirmShareHint') : null;
    panel.append(el('div', { class: 'panel-head files-head' },
      el('div', { class: 'files-head-copy' },
        el('h2', { class: 'section-label', text: t('app.metadataTitle') }),
        hint && el('p', { class: 'panel-sub', text: hint }),
      ),
      el('div', { class: 'files-head-controls' },
        toggleSwitch({
          checked: globalStrip.checked, indeterminate: globalStrip.indeterminate,
          disabled: !this.isEditable(), className: 'global-strip',
          label: t('app.stripMetadataGlobal'), ariaLabel: t('app.stripMetadataGlobal'),
          title: t('app.stripAllHint'), attrs: { 'data-global-strip': '' },
          onchange: (checked) => this.setGlobalStrip(checked),
        }),
        el('button', {
          type: 'button', class: 'btn btn-accept btn-small', text: t('app.acceptAll'),
          disabled: !canAcceptSome, onclick: () => this.acceptAllFiles(),
        }),
      ),
    ));
    const ordered = [...this.files].sort((a, b) => {
      const ai = a.shareAccepted ? (a.fileId ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
      const bi = b.shareAccepted ? (b.fileId ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
      return ai !== bi ? ai - bi : a.key - b.key;
    });
    const { items, page, pages } = this.slicePage(ordered, 'file');
    const viewport = el('div', { class: 'paged-viewport', dataset: { fileViewport: '' } });
    if (!items.length) {
      viewport.append(el('p', { class: 'empty muted', text: t('app.noFiles') }));
    } else {
      const list = el('ul', { class: 'file-list' });
      for (const entry of items) {
        const shared = entry.shareAccepted && entry.status === 'ready' && entry.result?.blob instanceof Blob;
        list.append(shared ? this.renderSharedFileRow(entry) : this.renderFileRow(entry));
      }
      viewport.append(list);
    }
    panel.append(viewport);
    const pager = this.renderPager('file', page, pages);
    if (pager) panel.append(pager);
    return panel;
  }

  renderSharedFileRow(entry) {
    const file = {
      id: entry.fileId, name: entry.result.name, size: entry.result.size, blob: entry.result.blob,
    };
    const ext = file.name.includes('.') ? file.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
    const info = this.fileProgressInfo(file);
    return el('li', { class: `file-row transfer-row${info.total > 0 && info.done === info.total ? ' is-complete' : ''}`, dataset: { transferId: file.id, fileKey: entry.key } },
      el('div', { class: 'file-top' },
        el('div', { class: 'file-info' },
          el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
          el('div', { class: 'file-name-wrap' },
            el('strong', { class: 'file-name', title: file.name, text: file.name }),
            el('span', { class: 'file-sub', text: formatBytes(file.size, getLocale()) }),
          ),
        ),
        el('div', { class: 'file-row-end' },
          el('div', { class: 'file-row-buttons' },
            previewAction({ id: file.id, name: file.name, ready: file.blob instanceof Blob, onOpen: (id, trigger) => this.openPreview(id, trigger) }),
            el('button', {
              type: 'button', class: 'btn btn-ghost btn-small metadata-report-button', text: t('app.findings'),
              disabled: !this.canViewReport(entry), onclick: () => this.openMetadataWindow(entry),
            }),
            el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.remove'), onclick: () => this.removeFile(entry.key) }),
          ),
        ),
      ),
      el('progress', {
        class: 'progress file-progress', 'data-transfer-bar': file.id, max: '1', step: 'any',
        value: String(info.ratio), 'aria-label': t('app.fileProgressLabel', { file: file.name }),
      }),
    );
  }

  renderClientPanel() {
    const listItems = Array.from(this.clients.values());
    const count = listItems.length;
    const panel = el('aside', { class: 'client-panel xp-panel', 'aria-label': t('app.clientsTitle') });
    panel.append(el('div', { class: 'panel-head client-head' },
      el('h2', { text: t('app.clientsTitle') }),
      el('span', {
        class: `count-badge${count >= this.maxClients ? ' is-full' : ''}`,
        title: count >= this.maxClients ? t('app.clientLimit', { max: this.maxClients }) : '',
        text: t('app.clientsCount', { count, max: this.maxClients }),
      }),
    ));
    const { items, page, pages } = this.slicePage(listItems, 'client');
    const viewport = el('div', { class: 'paged-viewport', dataset: { clientViewport: '' } });
    if (!items.length) {
      viewport.append(el('p', { class: 'empty muted', text: t('app.noClients') }));
    } else {
      const list = el('ul', { class: 'client-list' });
      for (const c of items) list.append(this.renderClientRow(c));
      viewport.append(list);
    }
    panel.append(viewport);
    const pager = this.renderPager('client', page, pages);
    if (pager) panel.append(pager);
    return panel;
  }

  canViewReport(entry) {
    const result = entry.result;
    if (!result || entry.status === 'error' || entry.status === 'analyzing' || entry.status === 'unack') return false;
    if (result.inspected) return true;
    return (result.notes || []).some((code) => ['malformedKept', 'readFailedKept', 'extensionMismatch'].includes(code));
  }

  openMetadataWindow(entry) {
    if (!this.canViewReport(entry)) return;
    if (this.metadataWindow) this.closeMetadataWindow(false);
    const previousFocus = document.activeElement;
    const closeBtn = el('button', {
      type: 'button', class: 'metadata-window-close', 'aria-label': t('app.closeWindow'),
      title: t('app.closeWindow'), text: '×',
    });
    const titleId = 'metadata-window-title';
    const title = el('strong', { id: titleId, class: 'metadata-window-title', text: t('app.metadataReportTitle') });
    const body = el('div', { class: 'metadata-window-body', tabindex: '0' }, this.renderReportContent(entry));
    const dialog = el('section', {
      class: 'metadata-window', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
    },
      el('header', { class: 'metadata-window-titlebar' },
        brandLogo(),
        title,
        closeBtn,
      ),
      body,
    );
    const backdrop = el('div', { class: 'metadata-window-backdrop' }, dialog);
    const state = { entryKey: entry.key, backdrop, title, body, closeBtn, previousFocus, onKeydown: null };
    const close = (restoreFocus = true) => this.closeMetadataWindow(restoreFocus);
    closeBtn.addEventListener('click', () => close());
    backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) close(); });
    state.onKeydown = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
      if (ev.key !== 'Tab') return;
      const focusables = [closeBtn, body];
      const current = focusables.indexOf(document.activeElement);
      if (current === -1) { ev.preventDefault(); closeBtn.focus(); return; }
      if (ev.shiftKey && current === 0) { ev.preventDefault(); focusables[focusables.length - 1].focus(); }
      else if (!ev.shiftKey && current === focusables.length - 1) { ev.preventDefault(); focusables[0].focus(); }
    };
    document.addEventListener('keydown', state.onKeydown, true);
    this.metadataWindow = state;
    document.body.classList.add('metadata-window-open');
    document.body.append(backdrop);
    closeBtn.focus();
  }

  closeMetadataWindow(restoreFocus = true) {
    const state = this.metadataWindow;
    if (!state) return;
    this.metadataWindow = null;
    document.removeEventListener('keydown', state.onKeydown, true);
    state.backdrop.remove();
    document.body.classList.remove('metadata-window-open');
    if (restoreFocus && state.previousFocus?.isConnected) {
      try { state.previousFocus.focus(); } catch { /* ignore */ }
    }
  }

  refreshMetadataWindow() {
    const state = this.metadataWindow;
    if (!state) return;
    const entry = this.files.find((f) => f.key === state.entryKey);
    if (!entry || !this.canViewReport(entry)) {
      this.closeMetadataWindow(false);
      return;
    }
    state.title.textContent = t('app.metadataReportTitle');
    state.closeBtn.setAttribute('aria-label', t('app.closeWindow'));
    state.closeBtn.title = t('app.closeWindow');
    clear(state.body);
    state.body.append(this.renderReportContent(entry));
  }

  renderFileRow(entry) {
    const result = entry.result;
    const displayName = result?.name || sanitizeFilename(entry.file.name);
    const ext = displayName.includes('.') ? displayName.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';
    const pendingShare = entry.status === 'ready' && !entry.shareAccepted;
    const pendingAck = entry.status === 'unack';
    const pending = pendingShare || pendingAck;
    const row = el('li', { class: `file-row${pending ? ' is-pending' : ''}${entry.status === 'error' ? ' is-error' : ''}`, dataset: { fileKey: entry.key } });
    const info = el('div', { class: 'file-info' },
      el('span', { class: 'file-badge', 'aria-hidden': 'true', text: ext || 'FILE' }),
      el('div', { class: 'file-name-wrap' },
        el('strong', { class: 'file-name', title: displayName, text: displayName }),
        el('span', { class: 'file-sub', text: formatBytes(entry.file.size, getLocale()) }),
      ),
    );
    const showSwitch = entry.eligible === true;
    const stripSwitch = () => toggleSwitch({
      checked: Boolean(entry.stripMetadata),
      disabled: Boolean(entry.shareAccepted) || !this.isEditable(),
      className: 'file-strip',
      label: t('app.stripMetadata'), ariaLabel: t('app.stripMetadata'),
      onchange: (checked) => this.setFileStrip(entry, checked),
    });
    const reportButton = () => el('button', {
      type: 'button', class: 'btn btn-ghost btn-small metadata-report-button', text: t('app.findings'),
      disabled: !this.canViewReport(entry), onclick: () => this.openMetadataWindow(entry),
    });
    let actions;
    if (entry.status === 'analyzing') {
      actions = el('div', { class: 'file-actions' },
        ...(showSwitch ? [stripSwitch()] : []),
        reportButton(),
        el('button', { type: 'button', class: 'btn btn-accept btn-small', text: t('app.accept'), disabled: true }),
        el('button', { type: 'button', class: 'btn btn-deny btn-small', text: t('app.deny'), onclick: () => this.denyFile(entry) }),
      );
    } else if (entry.status === 'error') {
      actions = el('div', { class: 'file-actions' },
        ...(showSwitch ? [stripSwitch()] : []),
        reportButton(),
        el('button', { type: 'button', class: 'btn btn-accept btn-small', text: t('app.shareOriginal'), onclick: () => this.acceptOriginal(entry) }),
        el('button', { type: 'button', class: 'btn btn-deny btn-small', text: t('app.deny'), onclick: () => this.denyFile(entry) }),
      );
    } else if (pendingAck) {
      actions = el('div', { class: 'file-actions' },
        reportButton(),
        el('button', { type: 'button', class: 'btn btn-accept btn-small', text: t('app.sendUnchanged'), onclick: () => this.acceptFile(entry) }),
        el('button', { type: 'button', class: 'btn btn-deny btn-small', text: t('app.deny'), onclick: () => this.denyFile(entry) }),
      );
    } else if (pendingShare) {
      actions = el('div', { class: 'file-actions' },
        ...(showSwitch ? [stripSwitch()] : []),
        reportButton(),
        el('button', { type: 'button', class: 'btn btn-accept btn-small', text: t('app.accept'), onclick: () => this.acceptFile(entry) }),
        el('button', { type: 'button', class: 'btn btn-deny btn-small', text: t('app.deny'), onclick: () => this.denyFile(entry) }),
      );
    } else {
      actions = el('div', { class: 'file-actions' },
        ...(showSwitch ? [stripSwitch()] : []),
        reportButton(),
        el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.remove'), onclick: () => this.removeFile(entry.key) }),
      );
    }
    row.append(el('div', { class: 'file-top' }, info, actions));
    if (entry.status === 'analyzing') {
      row.append(el('p', { class: 'file-status muted' }, el('span', { class: 'spinner spinner-small', 'aria-hidden': 'true' }), ` ${t('app.fileAnalyzing')}`));
    } else if (entry.status === 'error') {
      row.append(el('p', { class: 'file-status error', text: `${t('app.fileErrorTitle')} - ${errorText(entry.error)}` }));
    } else if (pendingAck) {
      row.append(el('p', { class: 'file-status pending', text: t('app.fileNotInspected') }));
    }
    return row;
  }

  renderReportContent(entry) {
    const result = entry.result || {};
    const parts = [];
    const entries = Array.isArray(result.entries) ? result.entries : [];
    if (entries.length) {
      const list = el('ul', { class: 'metadata-report-list' });
      for (const item of entries) {
        list.append(el('li', {},
          el('span', { class: 'metadata-report-label', text: this.metaLabel(item.id) }),
          item.count > 1 ? el('span', { class: 'metadata-report-count', text: `×${item.count}` }) : null,
          el('span', { class: `chip ${item.removed ? 'chip-removed' : 'chip-kept'}`, text: item.removed ? t('app.removed') : t('app.preserved') }),
        ));
      }
      parts.push(list);
    }
    const notes = (result.notes || []).map((code) => {
      const key = `app.note.${code}`;
      const text = t(key);
      return text === key ? null : el('p', { class: 'note', text });
    }).filter(Boolean);
    if (notes.length) parts.push(el('div', { class: 'metadata-report-notes' }, ...notes));
    if (!parts.length) parts.push(el('p', { class: 'metadata-empty muted', text: t('app.noFindings') }));
    return el('div', { class: 'metadata-report' }, ...parts);
  }

  metaLabel(id) {
    const key = `app.meta.${id}`;
    const text = t(key);
    if (text !== key) return text;
    const rawKey = `meta.${id}`;
    const raw = t(rawKey);
    if (raw !== rawKey) return raw;
    return t('meta.generic');
  }

  clientTerminal(c) {
    return ['declined', 'ended', 'error'].includes(c.status);
  }

  clientOffline(c) {
    if (!c.accepted) return false;
    if (this.clientTerminal(c)) return true;
    return !c.transportOnline && !c.peerOnline;
  }

  clientVisualState(c) {
    if (this.clientOffline(c)) return 'offline';
    if (c.status === 'complete') return 'complete';
    if (c.status === 'paused') return 'paused';
    return 'active';
  }

  clientStatus(c) {
    if (!c.accepted) {
      if (c.status === 'accepting') return t('app.clientConnecting');
      return t('app.clientWaiting');
    }
    if (c.status === 'declined') return t('app.clientDeclined');
    if (c.status === 'ended') return t('app.clientEnded');
    if (c.status === 'error') return t('app.clientError');
    if (!c.transportOnline && !c.peerOnline) return t('app.clientDisconnected');
    if (c.status === 'complete') return t('app.clientComplete');
    if (c.status === 'paused') return t('app.clientPaused');
    if (!c.transportOnline) return t('app.clientConnecting');
    if (c.status === 'transfer') return t('app.clientTransferring');
    if (c.status === 'connecting') return t('app.clientConnected');
    return t('app.clientWaiting');
  }

  renderClientRow(c) {
    const visual = this.clientVisualState(c);
    const pending = !c.accepted;
    const cls = `client-row${pending ? ' is-pending' : ' is-accepted'}${visual === 'offline' ? ' is-offline' : ''}${visual === 'complete' ? ' is-complete' : ''}${visual === 'paused' ? ' is-paused' : ''}`;
    const canControlPause = c.accepted && c.session && !this.clientTerminal(c) && c.status !== 'complete';
    const paused = c.status === 'paused';
    const pauseDisabled = paused ? !this.canResumeClient(c) : !this.canPauseClient(c);
    const row = el('li', { class: cls, dataset: { clientRow: c.key } },
      el('div', { class: 'client-main' },
        el('span', { class: 'client-avatar', 'aria-hidden': 'true' }),
        el('div', { class: 'client-copy' },
          el('div', { class: 'client-title' },
            el('strong', { class: 'client-name', text: c.name }),
            el('span', {
              class: `client-status${visual === 'offline' ? ' is-offline' : ''}`,
              text: this.clientStatus(c),
              ...(c.status === 'error' && c.error ? { title: t(fatalReasonKey(c.error), { code: c.error }) } : {}),
            }),
            c.accepted
              ? el('span', {
                class: 'client-progress-text', 'data-client-progress': c.key,
                title: this.clientProgressText(c), text: this.clientProgressText(c),
              })
              : null,
          ),
          this.clientSas(c.sas),
          c.accepted ? this.clientPath(c) : null,
        ),
        el('div', { class: 'client-actions' },
          pending
            ? [
              el('button', {
                type: 'button', class: 'btn btn-accept btn-small', text: t('app.acceptGuest'),
                disabled: c.status === 'accepting' || !this.clientOnCurrentRoom(c),
                onclick: () => this.acceptClient(c.key),
              }),
              el('button', {
                type: 'button', class: 'btn btn-deny btn-small', text: t('app.reject'),
                disabled: c.status === 'accepting', onclick: () => this.denyClient(c.key),
              }),
            ]
            : [
              canControlPause
                ? el('button', {
                  type: 'button', class: 'btn btn-ghost btn-small',
                  text: t(paused ? 'app.resume' : 'app.pause'), disabled: pauseDisabled,
                  onclick: () => this.toggleClientPause(c.key),
                })
                : null,
              el('button', { type: 'button', class: 'btn btn-ghost btn-small', text: t('app.remove'), onclick: () => this.removeClient(c.key) }),
            ],
        ),
      ),
      c.accepted
        ? el('progress', {
          class: 'progress client-progress', 'data-client-bar': c.key, max: '1', step: 'any',
          value: String(this.clientRatio(c)), 'aria-label': t('app.clientProgressLabel', { name: c.name }),
        })
        : null,
    );
    return row;
  }

  clientConnectionView(c) {
    if (c.accepted && !c.transportOnline) {
      const phase = c.connectionProgress?.phase || 'signaling';
      return { state: 'checking', key: connectionPhaseKey(phase) };
    }
    const state = normalizeConnectionPath(c.connectionPath);
    return { state, key: connectionPathKey(state) };
  }

  clientConnectionDetailKey(c) {
    if (!c.accepted || c.transportOnline || !c.connectionFailure) return null;
    return connectionFailureKey(c.connectionFailure);
  }

  clientPath(c) {
    const view = this.clientConnectionView(c);
    const detailKey = this.clientConnectionDetailKey(c);
    return el('div', { class: 'client-connection' },
      el('div', { class: `connection-path path-${view.state}`, dataset: { clientPath: c.key } },
        el('span', { class: 'connection-path-dot', 'aria-hidden': 'true' }),
        el('span', { class: 'connection-path-text', text: t(view.key) }),
      ),
      el('span', {
        class: 'connection-detail', dataset: { clientConnectionDetail: c.key },
        role: 'status', 'aria-live': 'polite',
        text: detailKey ? t(detailKey) : '', hidden: !detailKey,
      }),
    );
  }

  clientSas(sas) {
    return el('div', { class: 'client-code', 'aria-label': t('app.sasShort') },
      el('span', { class: 'client-symbols', 'aria-hidden': 'true', text: sas.symbols.join(' ') }),
      el('span', { class: 'client-digits', text: `${sas.digits.slice(0, 3)} ${sas.digits.slice(3)}` }),
    );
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

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}
