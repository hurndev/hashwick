/** Simple fixed-window in-memory limiter. One process per indexer; no shared state required. */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, number>();
  private readonly windows = new Map<string, number>();
  private lastSweep = Date.now();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  consume(key: string): { allowed: boolean; remaining: number } {
    const now = Date.now();
    const windowStart = this.windows.get(key) ?? 0;
    if (now - windowStart >= this.windowMs) {
      this.hits.set(key, 0);
      this.windows.set(key, now);
    }
    const used = this.hits.get(key) ?? 0;
    if (used >= this.limit) {
      return { allowed: false, remaining: 0 };
    }
    this.hits.set(key, used + 1);
    this.sweep(now);
    return { allowed: true, remaining: Math.max(0, this.limit - used - 1) };
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, start] of this.windows) {
      if (now - start >= this.windowMs * 2) {
        this.windows.delete(key);
        this.hits.delete(key);
      }
    }
  }
}

export interface RateClientRequest {
  headers: { [name: string]: string | string[] | undefined };
  socket: { remoteAddress?: string | null };
}

export function clientKey(req: RateClientRequest): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]!.trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return String(forwarded[0]).trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}
