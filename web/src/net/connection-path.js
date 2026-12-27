// Local-only classification of the selected WebRTC candidate pair. This never
// leaves the page and never exposes candidate addresses or SDP.
const PATH_KEYS = Object.freeze({
  checking: 'app.connectionPath.checking',
  'direct-local': 'app.connectionPath.directLocal',
  'direct-nat': 'app.connectionPath.directNat',
  relay: 'app.connectionPath.relay',
  unavailable: 'app.connectionPath.unavailable',
});
const CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx', 'relay']);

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

export function classifySelectedCandidatePair(stats) {
  const list = reportList(stats);
  const lookup = new Map();
  for (const report of list) if (typeof report.id === 'string') lookup.set(report.id, report);
  const pair = selectedPair(list, lookup);
  if (!pair) return null;
  const localType = lookup.get(pair.localCandidateId)?.candidateType;
  const remoteType = lookup.get(pair.remoteCandidateId)?.candidateType;
  if (!CANDIDATE_TYPES.has(localType) || !CANDIDATE_TYPES.has(remoteType)) return null;
  if (localType === 'relay' || remoteType === 'relay') return 'relay';
  if (localType === 'srflx' || localType === 'prflx' || remoteType === 'srflx' || remoteType === 'prflx') return 'direct-nat';
  return 'direct-local';
}

export function normalizeConnectionPath(value) {
  return Object.hasOwn(PATH_KEYS, value) ? value : 'unavailable';
}

export function connectionPathKey(value) {
  return PATH_KEYS[normalizeConnectionPath(value)];
}
