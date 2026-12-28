// Pure, local-only connection diagnostics. It maps observable transport facts
// to bounded UI keys and failure categories. It never receives or returns
// candidate lines, addresses, ports, SDP or peer identifiers.
import { candidateFamilies } from './ice-candidates.js';

export const CONNECTION_FAILURE = Object.freeze({
  SETUP: 'connection-setup',
  NO_ROUTE: 'no-route-candidates',
  NO_FAMILY: 'no-common-family',
  NO_PATH: 'no-direct-path',
  APPLICATION: 'candidate-application',
  INCOMPATIBLE: 'incompatible-peer',
  VERIFICATION: 'verification',
  LOST: 'connection-lost',
  UNAVAILABLE: 'unavailable',
});

const FAILURE_REASONS = new Set(Object.values(CONNECTION_FAILURE));
const PHASES = new Set(['signaling', 'discovering', 'checking', 'verifying', 'retrying', 'failed']);

const PHASE_KEYS = Object.freeze({
  signaling: 'app.connectionPhase.signaling',
  discovering: 'app.connectionPhase.discovering',
  checking: 'app.connectionPhase.checking',
  verifying: 'app.connectionPhase.verifying',
  retrying: 'app.connectionPhase.retrying',
  failed: 'app.connectionPhase.failed',
});

const FAILURE_KEYS = Object.freeze({
  [CONNECTION_FAILURE.SETUP]: 'app.connectionFailure.connectionSetup',
  [CONNECTION_FAILURE.NO_ROUTE]: 'app.connectionFailure.noRouteCandidates',
  [CONNECTION_FAILURE.NO_FAMILY]: 'app.connectionFailure.noCommonFamily',
  [CONNECTION_FAILURE.NO_PATH]: 'app.connectionFailure.noDirectPath',
  [CONNECTION_FAILURE.APPLICATION]: 'app.connectionFailure.candidateApplication',
  [CONNECTION_FAILURE.INCOMPATIBLE]: 'app.connectionFailure.incompatiblePeer',
  [CONNECTION_FAILURE.VERIFICATION]: 'app.connectionFailure.verification',
  [CONNECTION_FAILURE.LOST]: 'app.connectionFailure.connectionLost',
  [CONNECTION_FAILURE.UNAVAILABLE]: 'app.connectionFailure.unavailable',
});

function directCount(summary, side) {
  const value = summary?.[side];
  let total = 0;
  for (const family of ['ipv4', 'ipv6', 'unknown']) {
    const counts = value?.[family];
    if (!counts) continue;
    total += safeCount(counts.host) + safeCount(counts.srflx) + safeCount(counts.prflx);
  }
  return total;
}

/**
 * Classify a failed unauthenticated attempt using only its final safe summary.
 * `stage` is one of `setup`, `connect`, `verify` or `lost`.
 */
export function classifyConnectionFailure(stage, summary) {
  if (stage === 'lost') return CONNECTION_FAILURE.LOST;
  if (stage === 'verify') return CONNECTION_FAILURE.VERIFICATION;
  if (stage === 'setup') return CONNECTION_FAILURE.SETUP;
  if (stage !== 'connect' || !summary) return CONNECTION_FAILURE.UNAVAILABLE;
  const localObserved = directCount(summary, 'local');
  const remoteObserved = directCount(summary, 'remote');
  const exchange = summary.exchange?.remote;
  if (localObserved === 0) return CONNECTION_FAILURE.NO_ROUTE;
  if (remoteObserved === 0) {
    // Invalid, stale or otherwise rejected candidate signals prove that setup
    // was attempted but no usable remote candidate emerged from it.
    return (exchange?.signalsReceived || 0) > 0 ? CONNECTION_FAILURE.SETUP : CONNECTION_FAILURE.NO_ROUTE;
  }
  if (exchange && (exchange.sdpCandidates || 0) === 0 && (exchange.signalsAccepted || 0) > 0
    && (exchange.signalsApplied || 0) === 0 && (exchange.rejected?.addFailed || 0) > 0) {
    return CONNECTION_FAILURE.APPLICATION;
  }
  const local = candidateFamilies(summary.local).filter((family) => family !== 'unknown');
  const remote = candidateFamilies(summary.remote).filter((family) => family !== 'unknown');
  // Unknown families include browser-masked host candidates such as mDNS.
  // Only report a family mismatch when both sides exposed real IP families.
  if (local.length > 0 && remote.length > 0 && !remote.some((family) => local.includes(family))) {
    return CONNECTION_FAILURE.NO_FAMILY;
  }
  return CONNECTION_FAILURE.NO_PATH;
}


export const CONNECTION_TRIGGER = Object.freeze({
  CHANNEL_CLOSED: 'channel-closed',
  PEER_CONNECTION_FAILED: 'peer-connection-failed',
  PEER_CONNECTION_CLOSED: 'peer-connection-closed',
  PEER_CONNECTION_DISCONNECTED: 'peer-connection-disconnected',
  CONNECT_TIMEOUT: 'connect-timeout',
  OFFER_TIMEOUT: 'offer-timeout',
  AUTH_TIMEOUT: 'auth-timeout',
  ICE_SIGNAL_FAILED: 'ice-signaling-failed',
  OFFER_FAILED: 'offer-failed',
  ANSWER_FAILED: 'answer-failed',
  ANSWER_INVALID: 'answer-invalid',
  CONTROL_SEND_FAILED: 'control-send-failed',
  CANDIDATE_ADD_FAILED: 'candidate-add-failed',
  CAPABILITY_MISMATCH: 'capability-mismatch',
  UNKNOWN: 'unknown',
});

const TRIGGERS = new Set(Object.values(CONNECTION_TRIGGER));
const TRIGGER_INPUTS = Object.freeze({
  channel_closed: CONNECTION_TRIGGER.CHANNEL_CLOSED,
  pc_failed: CONNECTION_TRIGGER.PEER_CONNECTION_FAILED,
  pc_closed: CONNECTION_TRIGGER.PEER_CONNECTION_CLOSED,
  pc_disconnected: CONNECTION_TRIGGER.PEER_CONNECTION_DISCONNECTED,
  connect_timeout: CONNECTION_TRIGGER.CONNECT_TIMEOUT,
  offer_timeout: CONNECTION_TRIGGER.OFFER_TIMEOUT,
  auth_timeout: CONNECTION_TRIGGER.AUTH_TIMEOUT,
  ice_signal_failed: CONNECTION_TRIGGER.ICE_SIGNAL_FAILED,
  offer_failed: CONNECTION_TRIGGER.OFFER_FAILED,
  answer_failed: CONNECTION_TRIGGER.ANSWER_FAILED,
  answer_invalid: CONNECTION_TRIGGER.ANSWER_INVALID,
  control_send_failed: CONNECTION_TRIGGER.CONTROL_SEND_FAILED,
  candidate_add_failed: CONNECTION_TRIGGER.CANDIDATE_ADD_FAILED,
  capability_mismatch: CONNECTION_TRIGGER.CAPABILITY_MISMATCH,
});

export function normalizeConnectionTrigger(value) {
  if (TRIGGERS.has(value)) return value;
  return TRIGGER_INPUTS[value] || CONNECTION_TRIGGER.UNKNOWN;
}

export function normalizeConnectionPhase(value) {
  return PHASES.has(value) ? value : 'signaling';
}

export function connectionPhaseKey(value) {
  return PHASE_KEYS[normalizeConnectionPhase(value)];
}

export function normalizeConnectionFailure(value) {
  return FAILURE_REASONS.has(value) ? value : CONNECTION_FAILURE.UNAVAILABLE;
}

export function connectionFailureKey(value) {
  return FAILURE_KEYS[normalizeConnectionFailure(value)];
}


function safeCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1_000_000, Math.floor(n));
}
