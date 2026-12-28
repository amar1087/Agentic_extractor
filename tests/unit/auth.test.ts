// tests/unit/auth.test.ts
// PURPOSE: Password hashing, JWT issuing, requireRole and the encryption used for
// stored Gmail refresh tokens.

import type { Request, Response } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { hashPassword, issueToken, requireRole, verifyPassword } from "../../src/auth/session.js";
import { decrypt, encrypt } from "../../src/auth/crypto.js";
import { config } from "../../src/config.js";

describe("password hashing (scrypt)", () => {
  it("verifies the right password and rejects a wrong one", () => {
    const stored = hashPassword("s3cret-password");
    expect(verifyPassword("s3cret-password", stored)).toBe(true);
    expect(verifyPassword("s3cret-passwore", stored)).toBe(false);
  });

  it("salts each hash", () => {
    expect(hashPassword("same")).not.toBe(hashPassword("same"));
  });

  it("stores salt:hash in hex and never the password", () => {
    const stored = hashPassword("plaintext-pw");
    expect(stored).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(stored).not.toContain("plaintext-pw");
  });

  it.each(["", "nocolon", ":abcd", "abcd:"])("rejects a malformed stored value %j", (stored) => {
    expect(verifyPassword("x", stored)).toBe(false);
  });
});

describe("issueToken", () => {
  it("signs the claims with an 8-hour expiry", () => {
    const claims = { sub: "u1", orgId: "o1", role: "reviewer" as const, email: "r@x.test", name: "R" };
    const decoded = jwt.verify(issueToken(claims), config.jwtSecret) as JwtPayload;
    expect(decoded).toMatchObject(claims);
    expect(decoded.exp! - decoded.iat!).toBe(8 * 3600);
  });
});

describe("requireRole", () => {
  function run(role: string | undefined, allowed: ("admin" | "reviewer" | "viewer")[]) {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    const next = vi.fn();
    const req = { auth: role ? { role } : undefined } as unknown as Request;
    requireRole(...allowed)(req, res as unknown as Response, next);
    return { res, next };
  }

  it("lets an allowed role through", () => {
    expect(run("reviewer", ["admin", "reviewer"]).next).toHaveBeenCalledOnce();
  });

  it("answers 403 naming the user's role and the roles needed", () => {
    const { res, next } = run("viewer", ["admin", "reviewer"]);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].error).toBe(
      "Your account is a viewer; this needs admin or reviewer. Ask an admin to change your role on the Users page.",
    );
  });

  it("treats a missing session as role 'none'", () => {
    const { res } = run(undefined, ["admin"]);
    expect(res.json.mock.calls[0][0].error).toMatch(/^Your account is a none; this needs admin/);
  });
});

describe("token encryption (Gmail refresh tokens)", () => {
  it("round-trips", async () => {
    expect(await decrypt(await encrypt("1//refresh-token-value"))).toBe("1//refresh-token-value");
  });

  it("uses a fresh IV each time and doesn't contain the plaintext", async () => {
    const a = await encrypt("same-token");
    const b = await encrypt("same-token");
    expect(a).not.toBe(b);
    expect(a).not.toContain("same-token");
    expect(a.split(".")).toHaveLength(3);
  });

  it("detects tampering (GCM auth tag)", async () => {
    const [iv, tag, ct] = (await encrypt("token")).split(".");
    const flipped = Buffer.from(ct, "base64");
    flipped[0] ^= 0xff;
    await expect(decrypt([iv, tag, flipped.toString("base64")].join("."))).rejects.toThrow();
  });

  it("rejects a malformed value", async () => {
    await expect(decrypt("not-encrypted")).rejects.toThrow("Malformed encrypted value");
  });

  it("refuses to load without a 32-byte ENCRYPTION_KEY", async () => {
    vi.resetModules();
    vi.stubEnv("ENCRYPTION_KEY", "abcd");
    await expect(import("../../src/auth/crypto.js")).rejects.toThrow(/32-byte/);
    vi.unstubAllEnvs();
  });
});
