// Developer-facing console messages for connection attempts. Messages are
// assembled only from allowlisted enumerations and bounded counts. Raw ICE
// candidates, addresses, ports, SDP, identifiers and errors never reach this
// module, and nothing is sent to the relay.
import {
  CONNECTION_FAILURE, normalizeConnectionFailure, normalizeConnectionPhase, normalizeConnectionTrigger,
} from './connection-diagnostics.js';

export const CONNECTION_LOG_PREFIX = '[P2PTransfer connection]';
const FAILURE_TEXT = Object.freeze({
  [CONNECTION_FAILURE.SETUP]: 'connection setup did not complete',
  [CONNECTION_FAILURE.NO_ROUTE]: 'a usable direct route was not discovered',
  [CONNECTION_FAILURE.NO_FAMILY]: 'the devices have no usable address family in common',
  [CONNECTION_FAILURE.NO_PATH]: 'route pairs were found but none succeeded',
  [CONNECTION_FAILURE.APPLICATION]: 'received route candidates could not be applied',
  [CONNECTION_FAILURE.INCOMPATIBLE]: 'the other device is running an incompatible P2PTransfer version',
  [CONNECTION_FAILURE.VERIFICATION]: 'a route opened but verification did not complete',
  [CONNECTION_FAILURE.LOST]: 'the authenticated direct connection was interrupted',
  [CONNECTION_FAILURE.UNAVAILABLE]: 'the direct connection could not be completed',
});
const FAMILY_LABELS = Object.freeze({ ipv4: 'IPv4', ipv6: 'IPv6', mixed: 'mixed', unknown: 'unknown' });
const BUCKET_LABELS = ['host', 'srflx', 'prflx', 'relay', 'other'];
const PAIR_FAMILIES = ['ipv4', 'ipv6', 'mixed', 'unknown'];
const TRACE_TEXT = Object.freeze({
  'grant-sent': 'requested a guest-created offer',
  'grant-accepted': 'accepted the guest offer grant',
  'grant-expired': 'guest offer grant expired',
  'grant-signal-failed': 'guest offer request could not be sent',
  'retry-scheduled': 'next direct attempt scheduled',
  'retry-waiting': 'retry waiting for signaling and peer availability',
  'remote-candidate-add-failed': 'a received candidate could not be applied',
});

function count(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1_000_000, Math.floor(n));
}

function attemptNumber(value) {
  return Math.max(0, Math.min(1_000_000, Number.isInteger(value) ? value : 0));
}

function roleLabel(value) {
  return value === 'g' ? 'guest' : 'host';
}

function initiatorLabel(value) {
  return value === 'g' ? 'guest' : 'host';
}

function prefix(event) {
  return `${CONNECTION_LOG_PREFIX} ${roleLabel(event.role)}:`;
}

function sideSummary(label, side) {
  const parts = [];
  for (const family of ['ipv4', 'ipv6', 'unknown']) {
    const counts = side?.[family];
    if (!counts) continue;
    const values = BUCKET_LABELS
      .map((bucket) => [bucket, count(counts[bucket])])
      .filter(([, n]) => n > 0)
      .map(([bucket, n]) => `${bucket}=${n}`);
    if (values.length > 0) parts.push(`${FAMILY_LABELS[family]} ${values.join(', ')}`);
  }
  return `${label}: ${parts.length > 0 ? parts.join('; ') : 'none'}`;
}

function pairSummary(pairs) {
  if (!pairs) return 'pairs: none';
  const families = PAIR_FAMILIES
    .map((family) => [family, count(pairs[family])])
    .filter(([, n]) => n > 0)
    .map(([family, n]) => `${FAMILY_LABELS[family] || family}=${n}`);
  return `pairs=${count(pairs.total)}${families.length > 0 ? ` (${families.join(', ')})` : ''}`
    + ` succeeded=${count(pairs.succeeded)} checking=${count(pairs.checking)} failed=${count(pairs.failed)}`;
}

const REJECTION_LABELS = Object.freeze({
  staleOffer: 'stale-offer', wrongRole: 'wrong-role', malformed: 'malformed',
  bufferFull: 'buffer-full', authenticated: 'authenticated', closed: 'closed', addFailed: 'add-failed',
});

function exchangeSummary(exchange) {
  if (!exchange?.local || !exchange?.remote) return '';
  const local = exchange.local;
  const remote = exchange.remote;
  const rejected = Object.entries(REJECTION_LABELS)
    .map(([key, label]) => [label, count(remote.rejected?.[key])])
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label}=${value}`);
  return `exchange - local generated=${count(local.generated)} queued=${count(local.signalsQueued)}`
    + ` sent=${count(local.signalsSent)} failed=${count(local.signalsFailed)};`
    + ` remote received=${count(remote.signalsReceived)} accepted=${count(remote.signalsAccepted)}`
    + ` queued=${count(remote.signalsQueued)} flushed=${count(remote.signalsFlushed)}`
    + ` applied=${count(remote.signalsApplied)} description=${count(remote.sdpCandidates)}`
    + ` rejected=${rejected.length > 0 ? rejected.join(',') : '0'}`;
}

const SIGNAL_TYPE_LABELS = Object.freeze({
  offer: 'offer', answer: 'answer', ice: 'ice', requestOffer: 'request-offer', offerRequest: 'offer-request', cap: 'cap', other: 'other',
});
const SIGNAL_DROP_LABELS = Object.freeze({
  malformedOuter: 'malformed-outer', oversized: 'oversized', parseFailed: 'parse-failed',
  unknownClient: 'unknown-client', noSession: 'no-session', invalidType: 'invalid-type',
});
const RELAY_ERROR_LABELS = Object.freeze({
  peerBusy: 'peer-busy', rateLimited: 'rate-limited', signalTooLarge: 'signal-too-large',
  staleClient: 'stale-client', peerOffline: 'peer-offline', other: 'other',
});

function typeCounts(types) {
  return Object.entries(SIGNAL_TYPE_LABELS)
    .map(([key, label]) => [label, count(types?.[key])])
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label}=${value}`);
}

function labeledCounts(labels, source) {
  return Object.entries(labels)
    .map(([key, label]) => [label, count(source?.[key])])
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label}=${value}`);
}

function signalingSummary(signaling) {
  if (!signaling?.outbound || !signaling?.inbound || !signaling?.relayErrors) return '';
  const outTypes = typeCounts(signaling.outbound.byType);
  const inTypes = typeCounts(signaling.inbound.byType);
  const dropped = labeledCounts(SIGNAL_DROP_LABELS, signaling.inbound.dropped);
  const relayErrors = labeledCounts(RELAY_ERROR_LABELS, signaling.relayErrors);
  return `signals - out submitted=${count(signaling.outbound.submitted)} failed=${count(signaling.outbound.failed)}`
    + `${outTypes.length ? ` (${outTypes.join(',')})` : ''};`
    + ` in frames=${count(signaling.inbound.frames)} parsed=${count(signaling.inbound.parsed)}`
    + `${inTypes.length ? ` (${inTypes.join(',')})` : ''} dropped=${dropped.length ? dropped.join(',') : '0'};`
    + ` relay-errors=${relayErrors.length ? relayErrors.join(',') : '0'}`;
}

export function formatConnectionLog(event) {
  if (!event || typeof event !== 'object') return null;
  const attempt = attemptNumber(event.attempt);
  const base = prefix(event);
  if (event.kind === 'progress') {
    const phase = normalizeConnectionPhase(event.phase);
    if (phase === 'signaling') return `${base} attempt ${attempt} started by ${initiatorLabel(event.initiator)}`;
    const exchange = exchangeSummary(event.summary?.exchange);
    const signaling = signalingSummary(event.signaling);
    if (phase === 'discovering') {
      return `${base} attempt ${attempt}: looking for a direct route - `
        + `${sideSummary('local', event.summary?.local)}; ${sideSummary('remote', event.summary?.remote)}`
        + `${exchange ? `; ${exchange}` : ''}${signaling ? `; ${signaling}` : ''}`;
    }
    if (phase === 'checking') {
      return `${base} attempt ${attempt}: testing direct routes - ${pairSummary(event.summary?.pairs)}`
        + `${exchange ? `; ${exchange}` : ''}${signaling ? `; ${signaling}` : ''}`;
    }
    if (phase === 'verifying') return `${base} attempt ${attempt}: route opened; verifying connection`;
    if (phase === 'retrying') return `${base} attempt ${attempt}: trying another direct route with ${initiatorLabel(event.initiator)} as initiator`;
    return null;
  }
  if (event.kind === 'trace') {
    const text = TRACE_TEXT[event.code];
    if (!text) return null;
    const suffix = event.code === 'retry-scheduled' ? ` with ${initiatorLabel(event.initiator)} as initiator` : '';
    return `${base} attempt ${attempt}: ${text}${suffix}`;
  }
  if (event.kind === 'connected') {
    if (event.family === 'unknown') return `${base} attempt ${attempt}: connected directly, address family unavailable`;
    const family = FAMILY_LABELS[event.family] || 'unavailable';
    return `${base} attempt ${attempt}: connected directly via ${family}`;
  }
  if (event.kind === 'failed') {
    const reason = normalizeConnectionFailure(event.reason);
    const trigger = event.trigger ? `, trigger ${normalizeConnectionTrigger(event.trigger)}` : '';
    const exchange = exchangeSummary(event.exchange);
    const signaling = signalingSummary(event.signaling);
    return `${base} attempt ${attempt} failed (${reason}${trigger}): ${FAILURE_TEXT[reason]}`
      + `${exchange ? `; ${exchange}` : ''}${signaling ? `; ${signaling}` : ''}`;
  }
  return null;
}

export function logConnectionEvent(event, sink = console) {
  const text = formatConnectionLog(event);
  if (!text || !sink) return;
  try {
    if (event.kind === 'failed') sink.warn(text);
    else sink.info(text);
  } catch {
    // Local diagnostics must never affect connection state.
  }
}
