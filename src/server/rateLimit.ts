// src/server/rateLimit.ts
// PURPOSE: Tiny in-memory fixed-window limiter for the public demo (one process,
// so no Redis needed). Counts are lost on restart, which is fine for a demo.

import { NextFunction, Request, Response } from "express";

type Bucket = { count: number; resetAt: number };

export function createLimiter(opts: { max: number; windowMs: number }) {
  const buckets = new Map<string, Bucket>();

  // drop expired buckets so the map can't grow without bound
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  }, 60_000).unref();

  return {
    /** true if this key is still under the limit; counts the hit either way */
    hit(key: string): { ok: boolean; retryAfterSec: number } {
      const now = Date.now();
      let b = buckets.get(key);
      if (!b || b.resetAt <= now) {
        b = { count: 0, resetAt: now + opts.windowMs };
        buckets.set(key, b);
      }
      b.count++;
      return { ok: b.count <= opts.max, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
    },
    reset(key: string) {
      buckets.delete(key);
    },
  };
}

/** Client IP; behind a Cloudflare Tunnel every request comes from cloudflared, so use its header. */
export function clientIp(req: Request): string {
  return req.get("cf-connecting-ip") ?? req.ip ?? "unknown";
}

/** Express middleware limiting by a key derived from the request. */
export function limitBy(limiter: ReturnType<typeof createLimiter>, keyOf: (req: Request) => string, message: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const { ok, retryAfterSec } = limiter.hit(keyOf(req));
    if (ok) return next();
    res.setHeader("Retry-After", String(retryAfterSec));
    res.status(429).json({ error: message });
  };
}
