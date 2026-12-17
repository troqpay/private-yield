// Fixed-window counters in memory: enough for one instance of the service.

export class Limiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Counts one more for `key`; false when it is over the limit. */
  take(key: string): boolean {
    const now = this.now();
    if (this.windows.size > 50_000) for (const [name, window] of this.windows) if (window.resetAt <= now) this.windows.delete(name);
    const window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    window.count += 1;
    return window.count <= this.max;
  }
}
