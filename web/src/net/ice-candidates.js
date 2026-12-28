// Safe, bounded summaries of ICE candidates observed during gathering and
// signaling. Candidate text is parsed immediately for its category and
// address family, then reduced to counters plus a small deduplication key.
// Raw candidate lines, addresses and ports are never returned or retained.
export const CANDIDATE_FAMILIES = Object.freeze(['ipv4', 'ipv6', 'unknown']);
export const CANDIDATE_BUCKETS = Object.freeze(['host', 'srflx', 'prflx', 'relay', 'other']);
const TYPE_BUCKETS = new Set(['host', 'srflx', 'prflx', 'relay']);
const MAX_CANDIDATE_LINES = 512;

export function emptyCandidateSide() {
  return {
    ipv4: { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 },
    ipv6: { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 },
    unknown: { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 },
  };
}

function addressFamily(address) {
  if (typeof address !== 'string' || !address) return 'unknown';
  if (address.includes(':')) return 'ipv6';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)) return 'ipv4';
  return 'unknown';
}

function fingerprint(text) {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/** Reduce one trickled or SDP candidate line to family, bucket and dedup key. */
export function summarizeCandidate(candidate) {
  if (typeof candidate !== 'string' || candidate.length < 16 || candidate.length > 2048) return null;
  const line = (candidate.startsWith('a=') ? candidate.slice(2) : candidate).trim();
  const match = /^candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ ([A-Za-z0-9_-]+)(?:\s|$)/.exec(line);
  if (!match) return null;
  const type = match[7].toLowerCase();
  return {
    family: addressFamily(match[5]),
    bucket: TYPE_BUCKETS.has(type) ? type : 'other',
    key: fingerprint(line),
  };
}

/** Extract safe candidate summaries from a bounded SDP description. */
export function summarizeSdpCandidates(sdp) {
  if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > 131072) return [];
  const result = [];
  const seen = new Set();
  for (const rawLine of sdp.split(/\r?\n/)) {
    if (result.length >= MAX_CANDIDATE_LINES) break;
    const line = rawLine.trim();
    if (!line.startsWith('a=candidate:')) continue;
    const info = summarizeCandidate(line);
    if (!info || seen.has(info.key)) continue;
    seen.add(info.key);
    result.push(info);
  }
  return result;
}

export function createCandidateTracker() {
  return { summary: emptyCandidateSide(), seen: new Set(), count: 0 };
}

export function recordCandidate(tracker, info) {
  if (!tracker || !info || typeof info.key !== 'string' || tracker.seen.has(info.key)) return false;
  if (tracker.count >= MAX_CANDIDATE_LINES) return false;
  tracker.seen.add(info.key);
  tracker.count += 1;
  const counts = tracker.summary?.[info.family];
  if (!counts) return false;
  counts[info.bucket] = (counts[info.bucket] || 0) + 1;
  return true;
}

export function recordCandidateText(tracker, candidate) {
  return recordCandidate(tracker, summarizeCandidate(candidate));
}

export function recordSdpCandidates(tracker, sdp) {
  let added = 0;
  for (const info of summarizeSdpCandidates(sdp)) {
    if (recordCandidate(tracker, info)) added += 1;
  }
  return added;
}

/** Address families with at least one direct (non-relay) candidate. */
export function candidateFamilies(side) {
  const result = [];
  for (const family of CANDIDATE_FAMILIES) {
    const counts = side?.[family];
    if (!counts) continue;
    if (counts.host + counts.srflx + counts.prflx > 0) result.push(family);
  }
  return result;
}

export function snapshotCandidateSide(side) {
  const snapshot = emptyCandidateSide();
  for (const family of CANDIDATE_FAMILIES) {
    for (const bucket of CANDIDATE_BUCKETS) {
      snapshot[family][bucket] = Number.isInteger(side?.[family]?.[bucket]) ? side[family][bucket] : 0;
    }
  }
  return snapshot;
}

export const CANDIDATE_REJECTION = Object.freeze({
  STALE_OFFER: 'staleOffer',
  WRONG_ROLE: 'wrongRole',
  MALFORMED: 'malformed',
  BUFFER_FULL: 'bufferFull',
  AUTHENTICATED: 'authenticated',
  CLOSED: 'closed',
  ADD_FAILED: 'addFailed',
});

const REJECTION_KEYS = new Set(Object.values(CANDIDATE_REJECTION));

export function createCandidateExchange() {
  return {
    local: { generated: 0, signalsQueued: 0, signalsSent: 0, signalsFailed: 0 },
    remote: {
      signalsReceived: 0, signalsAccepted: 0, signalsQueued: 0, signalsFlushed: 0,
      signalsApplied: 0, sdpCandidates: 0, addFailureReported: false,
      rejected: {
        staleOffer: 0, wrongRole: 0, malformed: 0, bufferFull: 0,
        authenticated: 0, closed: 0, addFailed: 0,
      },
    },
  };
}

export function rejectRemoteCandidate(exchange, reason) {
  if (!exchange?.remote || !REJECTION_KEYS.has(reason)) return false;
  exchange.remote.rejected[reason] += 1;
  return true;
}

export function snapshotCandidateExchange(exchange) {
  if (!exchange?.local || !exchange?.remote) return null;
  const rejected = {};
  for (const key of Object.values(CANDIDATE_REJECTION)) rejected[key] = exchange.remote.rejected?.[key] || 0;
  return {
    local: {
      generated: exchange.local.generated || 0,
      signalsQueued: exchange.local.signalsQueued || 0,
      signalsSent: exchange.local.signalsSent || 0,
      signalsFailed: exchange.local.signalsFailed || 0,
    },
    remote: {
      signalsReceived: exchange.remote.signalsReceived || 0,
      signalsAccepted: exchange.remote.signalsAccepted || 0,
      signalsQueued: exchange.remote.signalsQueued || 0,
      signalsFlushed: exchange.remote.signalsFlushed || 0,
      signalsApplied: exchange.remote.signalsApplied || 0,
      sdpCandidates: exchange.remote.sdpCandidates || 0,
      rejected,
    },
  };
}
