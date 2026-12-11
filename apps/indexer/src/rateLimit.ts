/** Simple fixed-window in-memory limiter. One process per indexer; no shared state required. */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, number>();
  private readonly windows = new Map<string, number>();
  private lastSweep = Date.now();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Non-consuming check: would `consume` succeed right now, and if not, when does the window reset? */
  peek(key: string): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    const windowStart = this.windows.get(key) ?? 0;
    if (now - windowStart >= this.windowMs) {
      return { allowed: true, remaining: this.limit, retryAfterSec: 0 };
    }
    const used = this.hits.get(key) ?? 0;
    if (used >= this.limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((windowStart + this.windowMs - now) / 1000)),
      };
    }
    return { allowed: true, remaining: this.limit - used, retryAfterSec: 0 };
  }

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

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const trimmed = String(entry).trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

/**
 * Derive a rate-limit key for a request.
 *
 * `x-forwarded-for` is attacker-controlled unless the indexer is known to sit behind a
 * trusted reverse proxy, so it is only consulted when `trustProxy` is enabled. When it is,
 * the rightmost hop is used (the value appended/closest to our proxy) rather than the
 * spoofable leftmost entry, and `x-real-ip` takes precedence when present.
 */
export function clientKey(req: RateClientRequest, trustProxy = false): string {
  if (!trustProxy) {
    return req.socket.remoteAddress ?? 'unknown';
  }

  const realIp = firstHeaderValue(req.headers['x-real-ip']);
  if (realIp) return realIp;

  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    const hops = forwarded
      .split(',')
      .map((hop) => hop.trim())
      .filter((hop) => hop.length > 0);
    if (hops.length > 0) return hops[hops.length - 1]!;
  } else if (Array.isArray(forwarded)) {
    for (let i = forwarded.length - 1; i >= 0; i--) {
      const value = String(forwarded[i]).trim();
      if (value.length > 0) return value;
    }
  }

  return req.socket.remoteAddress ?? 'unknown';
}
