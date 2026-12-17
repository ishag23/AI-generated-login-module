/** Limits login attempts per account. Implement this over a shared store when running several servers. */
export interface LoginThrottle {
  /** Count one attempt for `key`. Resolves false if the key is over its limit. */
  attempt(key: string): Promise<boolean>;
  reset(key: string): Promise<void>;
}

/**
 * Fixed-window limiter held in this process's memory: it is not shared between
 * servers and is cleared on restart. Size is capped so that attempts against
 * many made-up emails cannot exhaust memory.
 */
export class MemoryLoginThrottle implements LoginThrottle {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor({ maxAttempts = 10, windowMs = 15 * 60_000, maxKeys = 100_000, now = Date.now } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.now = now;
  }

  // No await between reading and writing the count, so parallel attempts are all counted.
  async attempt(key: string): Promise<boolean> {
    const time = this.now();
    let entry = this.entries.get(key);
    if (!entry || time >= entry.resetAt) {
      this.entries.delete(key);
      if (this.entries.size >= this.maxKeys) {
        // Maps iterate in insertion order, so the first key has the oldest window.
        this.entries.delete(this.entries.keys().next().value!);
      }
      entry = { count: 0, resetAt: time + this.windowMs };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= this.maxAttempts;
  }

  async reset(key: string): Promise<void> {
    this.entries.delete(key);
  }
}
