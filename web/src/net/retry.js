// Shared bounded retry policy. Kept separate from transports and sessions so
// reconnection timing has one implementation and controllers cannot invent
// separate backoff rules.
export const RELAY_RETRY_LIMITS = Object.freeze({
  attemptTimeoutMs: 10_000,
  baseDelayMs: 1_000,
  maxDelayMs: 15_000,
});

// Direct WebRTC attempts use separate bounded phases so a slow mobile path is
// not discarded by one fixed offer timeout. Progress is observed locally.
export const CONNECTION_LIMITS = Object.freeze({
  signalingTimeoutMs: 15_000,
  connectTimeoutMs: 30_000,
  authTimeoutMs: 15_000,
  gatherTimeoutMs: 2_500,
  capabilityTimeoutMs: 5_000,
  progressPollMs: 750,
});

export const SESSION_RECOVERY_LIMITS = Object.freeze({
  windowMs: 60_000,
  stableMs: 10_000,
  attemptTimeoutMs: 10_000,
  baseDelayMs: 500,
  maxDelayMs: 5_000,
});

// attempts starts at 1 for the first retry after the initial attempt fails.
export function retryDelay(attempts, limits, random = Math.random) {
  const n = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  const exponential = Math.min(limits.maxDelayMs, limits.baseDelayMs * 2 ** Math.min(n - 1, 4));
  const jitter = 0.8 + Math.min(1, Math.max(0, Number(random()) || 0)) * 0.4;
  return Math.min(limits.maxDelayMs, Math.round(exponential * jitter));
}

export function relayRetryDelay(attempts, random = Math.random) {
  return retryDelay(attempts, RELAY_RETRY_LIMITS, random);
}

export function sessionRetryDelay(attempts, random = Math.random) {
  return retryDelay(attempts, SESSION_RECOVERY_LIMITS, random);
}
