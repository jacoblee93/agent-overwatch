/**
 * A monotonically increasing version counter with long-poll support. Anything
 * that changes state the watch cares about calls `bump()`; clients call
 * `waitForChange(since, ms)` to block until there is something new.
 */
export class ChangeFeed {
  private version = 1;
  private waiters = new Set<() => void>();
  private listeners = new Set<(v: number) => void>();

  get current() {
    return this.version;
  }

  bump() {
    this.version++;
    for (const w of this.waiters) w();
    this.waiters.clear();
    for (const l of this.listeners) l(this.version);
  }

  subscribe(fn: (v: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  waitForChange(since: number, timeoutMs: number): Promise<void> {
    if (since !== this.version || timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }
}
