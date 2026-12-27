// One active analysis job at a time with latest-request-wins coalescing. A
// metadata toggle replaces a queued job instead of growing the worker backlog.
export class AnalysisQueue {
  constructor({ worker, onResult, onError }) {
    this.worker = worker;
    this.onResult = onResult;
    this.onError = onError;
    this.pending = new Map();
    this.active = null;
    this.disposed = false;
    this.worker.onmessage = (event) => this._handleResult(event?.data);
    this.worker.onerror = () => this._fail();
  }

  schedule(job) {
    if (this.disposed) return;
    this.pending.set(job.id, job);
    if (this.active?.id === job.id) this.active.ignored = true;
    this._pump();
  }

  cancel(id) {
    this.pending.delete(id);
    if (this.active?.id === id) this.active.ignored = true;
  }

  clear() {
    this.active = null;
    this.pending.clear();
  }

  dispose() {
    this.disposed = true;
    this.clear();
    this.worker.onmessage = null;
    this.worker.onerror = null;
  }

  _pump() {
    if (this.disposed || this.active) return;
    const next = this.pending.entries().next();
    if (next.done) return;
    const [id, job] = next.value;
    this.pending.delete(id);
    this.active = { id, job, ignored: false };
    this.worker.postMessage(job);
  }

  _handleResult(result) {
    const active = this.active;
    if (!active || !result || result.requestId !== active.job.requestId) return;
    this.active = null;
    if (!active.ignored) {
      try {
        this.onResult?.(result);
      } finally {
        this._pump();
      }
      return;
    }
    this._pump();
  }

  _fail() {
    const active = this.active;
    this.clear();
    if (active) this.onError?.(active.job);
  }
}
