import { isIP } from 'net';
import type { Request } from 'express';

export type RateDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Per-key fixed-window limiter kept in memory (MF-D6). Memory is bounded:
 * expired windows are purged at least once per window and, if `maxKeys` is
 * reached, the oldest window is evicted before a new key is tracked.
 */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<
    string,
    { start: number; count: number }
  >();
  private lastPurge = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly maxKeys = 10_000,
  ) {}

  get trackedKeys(): number {
    return this.windows.size;
  }

  hit(key: string, nowMs: number): RateDecision {
    // A full purge is O(keys): at most once per window, or once per second
    // while full; eviction below keeps the bound in between.
    if (
      nowMs - this.lastPurge >= this.windowMs ||
      (this.windows.size >= this.maxKeys && nowMs - this.lastPurge >= 1000)
    )
      this.purge(nowMs);
    let window = this.windows.get(key);
    if (!window || nowMs - window.start >= this.windowMs) {
      // Re-inserting keeps the map ordered by window start for eviction.
      this.windows.delete(key);
      for (const oldest of this.windows.keys()) {
        if (this.windows.size < this.maxKeys) break;
        this.windows.delete(oldest);
      }
      window = { start: nowMs, count: 0 };
      this.windows.set(key, window);
    }
    if (window.count >= this.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((window.start + this.windowMs - nowMs) / 1000),
        ),
      };
    }
    window.count += 1;
    return { allowed: true };
  }

  private purge(nowMs: number): void {
    this.lastPurge = nowMs;
    for (const [key, window] of this.windows) {
      if (nowMs - window.start >= this.windowMs) this.windows.delete(key);
    }
  }
}

/** Global cap of concurrent fallback responses; each slot is released once. */
export class StreamSlots {
  private inUse = 0;

  constructor(private readonly max: number) {}

  get active(): number {
    return this.inUse;
  }

  tryAcquire(): (() => void) | null {
    if (this.inUse >= this.max) return null;
    this.inUse += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inUse -= 1;
    };
  }
}

function header(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? undefined : value;
}

/**
 * Best-effort client address for the per-IP limiter. The API runs behind
 * Render's Cloudflare edge and `trust proxy` is not configured, so `req.ip`
 * would be the proxy for everybody. Cloudflare overwrites `CF-Connecting-IP`;
 * otherwise the first `X-Forwarded-For` entry is used. Both can be forged by a
 * client that bypasses the edge, which only lets it dodge this soft limit:
 * the global stream cap and the monthly byte budget still apply.
 */
export function clientAddress(req: Request): string {
  const cf = header(req, 'cf-connecting-ip')?.trim();
  if (cf && isIP(cf)) return cf;
  const forwarded = header(req, 'x-forwarded-for')?.split(',', 1)[0]?.trim();
  if (forwarded && isIP(forwarded)) return forwarded;
  return req.socket?.remoteAddress ?? 'unknown';
}
