// Safe boundary counters for relay signaling. They observe only fixed inner
// message types, fixed drop reasons and fixed relay error codes. Signal data,
// candidates, SDP, client identifiers and raw relay errors never enter here.
import { SIGNAL_CAPABILITY_TYPE } from './signal-version.js';

const TYPE_BUCKETS = Object.freeze({
  offer: 'offer', answer: 'answer', ice: 'ice',
  request_offer: 'requestOffer', offer_request: 'offerRequest',
  [SIGNAL_CAPABILITY_TYPE]: 'cap',
});
const DROP_REASONS = Object.freeze({
  MALFORMED_OUTER: 'malformedOuter',
  OVERSIZED: 'oversized',
  PARSE_FAILED: 'parseFailed',
  NO_SESSION: 'noSession',
  INVALID_TYPE: 'invalidType',
});
const DROP_KEYS = new Set(Object.values(DROP_REASONS));
const RELAY_ERRORS = Object.freeze({
  peerBusy: 'peerBusy', rateLimited: 'rateLimited', signalTooLarge: 'signalTooLarge',
  staleClient: 'staleClient', peerOffline: 'peerOffline', other: 'other',
});
const RELAY_ERROR_INPUTS = Object.freeze({
  peer_busy: 'peerBusy', rate_limited: 'rateLimited', signal_too_large: 'signalTooLarge',
  stale_client: 'staleClient', peer_offline: 'peerOffline',
});

function emptyTypes() {
  return { offer: 0, answer: 0, ice: 0, requestOffer: 0, offerRequest: 0, cap: 0, other: 0 };
}

export function createSignalingDiagnostics() {
  return {
    outbound: { submitted: 0, failed: 0, byType: emptyTypes() },
    inbound: {
      frames: 0, parsed: 0, byType: emptyTypes(),
      dropped: {
        malformedOuter: 0, oversized: 0, parseFailed: 0,
        noSession: 0, invalidType: 0,
      },
    },
    relayErrors: {
      peerBusy: 0, rateLimited: 0, signalTooLarge: 0,
      staleClient: 0, peerOffline: 0, other: 0,
    },
  };
}

function signalTypeFromParsed(value) {
  if (!value || typeof value !== 'object' || typeof value.t !== 'string') return 'other';
  return Object.hasOwn(TYPE_BUCKETS, value.t) ? TYPE_BUCKETS[value.t] : 'other';
}

function signalTypeFromData(data) {
  if (typeof data !== 'string' || data.length === 0) return 'other';
  try {
    return signalTypeFromParsed(JSON.parse(data));
  } catch {
    return 'other';
  }
}

function recordOutboundSignal(diagnostics, type, ok) {
  if (!diagnostics) return;
  if (ok) diagnostics.outbound.submitted += 1;
  else diagnostics.outbound.failed += 1;
  diagnostics.outbound.byType[type] = (diagnostics.outbound.byType[type] || 0) + 1;
}

function recordInboundSignalFrame(diagnostics) {
  if (diagnostics) diagnostics.inbound.frames += 1;
}

function recordInboundSignalParsed(diagnostics, type) {
  if (!diagnostics) return;
  diagnostics.inbound.parsed += 1;
  diagnostics.inbound.byType[type] = (diagnostics.inbound.byType[type] || 0) + 1;
}

export function sendTrackedSignal(diagnostics, data, maxBytes, send) {
  const type = signalTypeFromData(data);
  let ok = false;
  if (typeof data === 'string' && data.length > 0 && data.length <= maxBytes) {
    try {
      ok = Boolean(send(data));
    } catch {
      ok = false;
    }
  }
  recordOutboundSignal(diagnostics, type, ok);
  return ok;
}

export function recordInboundSignalDropped(diagnostics, reason) {
  if (diagnostics?.inbound?.dropped && DROP_KEYS.has(reason)) diagnostics.inbound.dropped[reason] += 1;
}

export function parseInboundSignal(diagnostics, data, maxBytes) {
  recordInboundSignalFrame(diagnostics);
  if (typeof data !== 'string' || data.length === 0) {
    recordInboundSignalDropped(diagnostics, 'malformedOuter');
    return null;
  }
  if (data.length > maxBytes) {
    recordInboundSignalDropped(diagnostics, 'oversized');
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    recordInboundSignalDropped(diagnostics, 'parseFailed');
    return null;
  }
  const type = signalTypeFromParsed(parsed);
  recordInboundSignalParsed(diagnostics, type);
  if (type === 'other') {
    recordInboundSignalDropped(diagnostics, 'invalidType');
    return null;
  }
  return parsed;
}

export function recordRelayError(diagnostics, code) {
  if (!diagnostics) return;
  const key = RELAY_ERROR_INPUTS[code] || RELAY_ERRORS.other;
  diagnostics.relayErrors[key] += 1;
}

export function snapshotSignalingDiagnostics(diagnostics) {
  if (!diagnostics) return null;
  return {
    outbound: {
      submitted: diagnostics.outbound.submitted,
      failed: diagnostics.outbound.failed,
      byType: { ...diagnostics.outbound.byType },
    },
    inbound: {
      frames: diagnostics.inbound.frames,
      parsed: diagnostics.inbound.parsed,
      byType: { ...diagnostics.inbound.byType },
      dropped: { ...diagnostics.inbound.dropped },
    },
    relayErrors: { ...diagnostics.relayErrors },
  };
}

export function diffSignalingDiagnostics(current, baseline) {
  if (!current) return null;
  const now = snapshotSignalingDiagnostics(current);
  if (!baseline) return now;
  const subtract = (a, b) => Math.max(0, (a || 0) - (b || 0));
  const types = (a, b) => {
    const out = { ...a };
    for (const key of Object.keys(out)) out[key] = subtract(out[key], b?.[key]);
    return out;
  };
  return {
    outbound: {
      submitted: subtract(now.outbound.submitted, baseline.outbound?.submitted),
      failed: subtract(now.outbound.failed, baseline.outbound?.failed),
      byType: types(now.outbound.byType, baseline.outbound?.byType),
    },
    inbound: {
      frames: subtract(now.inbound.frames, baseline.inbound?.frames),
      parsed: subtract(now.inbound.parsed, baseline.inbound?.parsed),
      byType: types(now.inbound.byType, baseline.inbound?.byType),
      dropped: types(now.inbound.dropped, baseline.inbound?.dropped),
    },
    relayErrors: types(now.relayErrors, baseline.relayErrors),
  };
}
