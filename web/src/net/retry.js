// Host relay recovery policy. Kept separate from RelaySocket so the transport
// stays a dumb connection and the host owns when a lost registration is retried.
export const RELAY_RETRY_LIMITS = Object.freeze({
  attemptTimeoutMs: 10_000,
  baseDelayMs: 1_000,
  maxDelayMs: 15_000,
});

// attempts starts at 1 for the first retry after the initial connection fails.
export function relayRetryDelay(attempts, random = Math.random) {
  const n = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  const exponential = Math.min(RELAY_RETRY_LIMITS.maxDelayMs, RELAY_RETRY_LIMITS.baseDelayMs * 2 ** Math.min(n - 1, 4));
  const jitter = 0.8 + Math.min(1, Math.max(0, Number(random()) || 0)) * 0.4;
  return Math.min(RELAY_RETRY_LIMITS.maxDelayMs, Math.round(exponential * jitter));
}
