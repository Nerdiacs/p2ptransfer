// Local-only classification of WebRTC candidates and the selected candidate
// pair. This never leaves the page and never exposes addresses or SDP. The
// summary intentionally contains only bounded counts and address families.
const PATH_KEYS = Object.freeze({
  checking: 'app.connectionPath.checking',
  'direct-local': 'app.connectionPath.directLocal',
  'direct-nat': 'app.connectionPath.directNat',
  unavailable: 'app.connectionPath.unavailable',
});
const CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx']);
const PAIR_FAMILIES = ['ipv4', 'ipv6', 'mixed', 'unknown'];

function emptyPairBuckets() {
  return {
    total: 0, succeeded: 0, checking: 0, failed: 0, other: 0,
    ipv4: 0, ipv6: 0, mixed: 0, unknown: 0,
  };
}

function reportList(stats) {
  const list = [];
  if (!stats) return list;
  if (typeof stats.forEach === 'function') {
    stats.forEach((report) => { if (report && typeof report === 'object') list.push(report); });
  } else if (typeof stats === 'object') {
    for (const report of (Array.isArray(stats) ? stats : Object.values(stats))) {
      if (report && typeof report === 'object') list.push(report);
    }
  }
  return list;
}

function addressFamily(report) {
  const address = typeof report?.address === 'string'
    ? report.address
    : (typeof report?.ip === 'string' ? report.ip : '');
  if (!address) return 'unknown';
  if (address.includes(':')) return 'ipv6';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)) return 'ipv4';
  return 'unknown';
}

function pairFamily(local, remote) {
  const a = addressFamily(local);
  const b = addressFamily(remote);
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return a === b ? a : 'mixed';
}

function selectedPair(list, lookup) {
  for (const report of list) {
    if (report.type !== 'transport' || typeof report.selectedCandidatePairId !== 'string') continue;
    const pair = lookup.get(report.selectedCandidatePairId);
    if (pair?.type === 'candidate-pair') return pair;
  }
  const pairs = list.filter((report) => report.type === 'candidate-pair');
  return pairs.find((pair) => pair.selected === true)
    || pairs.find((pair) => pair.nominated === true && pair.state === 'succeeded')
    || pairs.find((pair) => pair.state === 'succeeded')
    || null;
}

function lookupReports(stats) {
  const list = reportList(stats);
  const lookup = new Map();
  for (const report of list) if (typeof report.id === 'string') lookup.set(report.id, report);
  return { list, lookup };
}

export function emptyPairSummary() {
  return emptyPairBuckets();
}

/** Return only safe aggregate facts about ICE candidate pairs. */
export function summarizePairStats(stats) {
  const { list, lookup } = lookupReports(stats);
  const pairs = emptyPairBuckets();
  for (const report of list) {
    if (report.type !== 'candidate-pair') continue;
    pairs.total += 1;
    if (report.state === 'succeeded') pairs.succeeded += 1;
    else if (report.state === 'failed') pairs.failed += 1;
    else if (report.state === 'waiting' || report.state === 'in-progress' || report.state === 'frozen') pairs.checking += 1;
    else pairs.other += 1;
    const family = pairFamily(lookup.get(report.localCandidateId), lookup.get(report.remoteCandidateId));
    pairs[family] += 1;
  }
  return pairs;
}

/** Selected-pair path and address family, or null when unavailable. */
export function selectedConnectionInfo(stats) {
  const { list, lookup } = lookupReports(stats);
  const pair = selectedPair(list, lookup);
  if (!pair) return null;
  const local = lookup.get(pair.localCandidateId);
  const remote = lookup.get(pair.remoteCandidateId);
  const localType = local?.candidateType;
  const remoteType = remote?.candidateType;
  if (!CANDIDATE_TYPES.has(localType) || !CANDIDATE_TYPES.has(remoteType)) return null;
  const state = localType === 'srflx' || localType === 'prflx' || remoteType === 'srflx' || remoteType === 'prflx'
    ? 'direct-nat'
    : 'direct-local';
  return { state, family: pairFamily(local, remote) };
}

export function classifySelectedCandidatePair(stats) {
  return selectedConnectionInfo(stats)?.state ?? null;
}

export function normalizeConnectionPath(value) {
  return Object.hasOwn(PATH_KEYS, value) ? value : 'unavailable';
}

export function connectionPathKey(value) {
  return PATH_KEYS[normalizeConnectionPath(value)];
}
