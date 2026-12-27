// One recovery window for an accepted session. Signaling is the route used to
// repair a missing data transport, not a substitute for it: reconnecting the
// relay never restarts this clock. A session is fully healthy only while both
// signaling and a stable authenticated transport are available.
import { SESSION_RECOVERY_LIMITS } from './retry.js';

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

export class SessionRecovery {
  constructor({
    signaling = false,
    direct = false,
    now = defaultNow,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    onClose = () => {},
    limits = SESSION_RECOVERY_LIMITS,
  } = {}) {
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onClose = onClose;
    this.limits = limits;
    this.signaling = Boolean(signaling);
    this.direct = Boolean(direct);
    this.directStable = false;
    this.directSince = 0;
    this.stableTimer = null;
    this.unhealthySince = null;
    this.deadlineTimer = null;
    this.closed = false;
    this.disposed = false;
    const at = now();
    if (this.direct) {
      this.directSince = at;
      this.armStable(at);
    }
    this.evaluate(at);
  }

  setSignaling(online) {
    if (this.closed || this.disposed) return;
    this.signaling = Boolean(online);
    this.evaluate(this.now());
  }

  setDirect(online) {
    if (this.closed || this.disposed) return;
    const next = Boolean(online);
    const now = this.now();
    if (next && !this.direct) {
      this.directSince = now;
      this.armStable(now);
    } else if (!next && this.direct) {
      this.clearStable();
      this.directStable = false;
      this.directSince = 0;
    }
    this.direct = next;
    this.evaluate(now);
  }

  check() {
    if (this.closed || this.disposed) return;
    this.evaluate(this.now());
  }

  canRetrySignaling() {
    if (this.closed || this.disposed) return false;
    return this.direct || !this.expired(this.now());
  }

  remainingMs() {
    if (this.unhealthySince === null) return this.limits.windowMs;
    return Math.max(0, this.unhealthySince + this.limits.windowMs - this.now());
  }

  expired(now = this.now()) {
    return this.unhealthySince !== null && now - this.unhealthySince >= this.limits.windowMs;
  }

  dispose() {
    this.disposed = true;
    this.clearStable();
    this.clearDeadline();
  }

  evaluate(now) {
    if (this.closed || this.disposed) return;
    if (this.direct && !this.directStable && now - this.directSince >= this.limits.stableMs) {
      this.directStable = true;
      this.clearStable();
    }
    if (this.signaling && this.directStable) {
      this.unhealthySince = null;
      this.clearDeadline();
      return;
    }
    if (this.unhealthySince === null) this.unhealthySince = now;
    const deadlineAt = this.unhealthySince + this.limits.windowMs;
    if (now < deadlineAt) {
      this.armDeadline(now, deadlineAt);
      return;
    }
    this.clearDeadline();
    // An authenticated transport that is still within its stability check is
    // allowed to finish that check. A drop before confirmation closes here.
    if (this.direct) return;
    this.close();
  }

  close() {
    if (this.closed || this.disposed) return;
    this.closed = true;
    this.clearStable();
    this.clearDeadline();
    this.onClose();
  }

  armStable(now) {
    this.clearStable();
    const due = this.directSince + this.limits.stableMs;
    this.stableTimer = this.setTimer(() => {
      this.stableTimer = null;
      this.evaluate(this.now());
    }, Math.max(0, due - now));
  }

  armDeadline(now, due) {
    if (this.deadlineTimer) return;
    this.deadlineTimer = this.setTimer(() => {
      this.deadlineTimer = null;
      this.evaluate(this.now());
    }, Math.max(0, due - now));
  }

  clearStable() {
    if (!this.stableTimer) return;
    this.clearTimer(this.stableTimer);
    this.stableTimer = null;
  }

  clearDeadline() {
    if (!this.deadlineTimer) return;
    this.clearTimer(this.deadlineTimer);
    this.deadlineTimer = null;
  }
}
