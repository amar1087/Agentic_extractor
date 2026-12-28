// tests/unit/rate-limit.test.ts
// PURPOSE: The rate limiter, its per-key middleware and client IP detection.

import type { Request, Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIp, createLimiter, limitBy } from "../../src/server/rateLimit.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createLimiter", () => {
  it("allows up to max hits per key, then blocks", () => {
    const l = createLimiter({ max: 3, windowMs: 60_000 });
    expect([1, 2, 3].map(() => l.hit("a").ok)).toEqual([true, true, true]);
    expect(l.hit("a").ok).toBe(false);
    expect(l.hit("b").ok).toBe(true); // keys are independent
  });

  it("reports seconds until the window resets", () => {
    vi.useFakeTimers({ now: 0 });
    const l = createLimiter({ max: 1, windowMs: 60_000 });
    l.hit("a");
    vi.setSystemTime(15_000);
    expect(l.hit("a")).toEqual({ ok: false, retryAfterSec: 45 });
  });

  it("opens again after the window passes", () => {
    vi.useFakeTimers({ now: 0 });
    const l = createLimiter({ max: 1, windowMs: 1_000 });
    l.hit("a");
    expect(l.hit("a").ok).toBe(false);
    vi.setSystemTime(1_001);
    expect(l.hit("a").ok).toBe(true);
  });

  it("reset() clears a key", () => {
    const l = createLimiter({ max: 1, windowMs: 60_000 });
    l.hit("a");
    l.reset("a");
    expect(l.hit("a").ok).toBe(true);
  });
});

describe("limitBy middleware", () => {
  function fakeRes() {
    const headers: Record<string, string> = {};
    const res = {
      headers,
      setHeader: (k: string, v: string) => (headers[k] = v),
      status: vi.fn(),
      json: vi.fn(),
    };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    return res;
  }

  it("calls next() under the limit and answers 429 with Retry-After over it", () => {
    const mw = limitBy(createLimiter({ max: 1, windowMs: 60_000 }), () => "k", "Slow down");
    const next = vi.fn();
    mw({} as unknown as Request, fakeRes() as unknown as Response, next);
    expect(next).toHaveBeenCalledOnce();

    const res = fakeRes();
    mw({} as unknown as Request, res as unknown as Response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({ error: "Slow down" });
    expect(Number(res.headers["Retry-After"])).toBeGreaterThan(0);
  });
});

describe("clientIp", () => {
  const req = (headers: Record<string, string>, ip?: string) => ({ get: (h: string) => headers[h.toLowerCase()], ip }) as unknown as Request;

  it("prefers Cloudflare's connecting-IP header (behind the tunnel every request comes from cloudflared)", () => {
    expect(clientIp(req({ "cf-connecting-ip": "203.0.113.9" }, "127.0.0.1"))).toBe("203.0.113.9");
  });

  it("falls back to req.ip, then 'unknown'", () => {
    expect(clientIp(req({}, "198.51.100.4"))).toBe("198.51.100.4");
    expect(clientIp(req({}))).toBe("unknown");
  });
});
