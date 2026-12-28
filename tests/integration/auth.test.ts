// tests/integration/auth.test.ts
// PURPOSE: Login, sessions and the public health endpoints over HTTP.

import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config.js";
import { app } from "../../src/server/app.js";
import { FakeLLM, startFakeLLM } from "../helpers/fake-llm.js";
import { bearer, cookie, createOrg, createUser, PASSWORD, prisma, resetDb, tokenFor } from "../helpers/db.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let llm: FakeLLM;
let ipCounter = 0;
const ip = () => `198.51.100.${++ipCounter}`; // the login limiter counts per IP, so each test gets its own

beforeAll(async () => {
  await resetDb();
  llm = await startFakeLLM();
  config.llm.baseUrl = llm.url;
});
afterAll(() => llm.close());

describe("POST /api/auth/login", () => {
  let user: Awaited<ReturnType<typeof createUser>>;
  beforeEach(async () => {
    const org = await createOrg();
    user = await createUser(org.id, "reviewer", { email: `login-${Date.now()}@example.test` });
  });

  it("signs in and sets an httpOnly session cookie", async () => {
    const res = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { id: user.id, email: user.email, name: user.name, role: "reviewer" } });
    const setCookie = res.headers["set-cookie"][0];
    expect(setCookie).toMatch(/^ae_token=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(JSON.stringify(res.body)).not.toContain("passwordHash");
  });

  it("matches the email case-insensitively", async () => {
    const res = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: user.email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it("gives the same error for a wrong password and an unknown email", async () => {
    const wrong = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: user.email, password: "nope" });
    const unknown = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: "ghost@example.test", password: "nope" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual({ error: "Invalid email or password" });
    expect(unknown.body).toEqual(wrong.body);
  });

  it("validates the body", async () => {
    const res = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: "not-an-email", password: "" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid request");
    expect(res.body.issues).toEqual(expect.arrayContaining([expect.stringMatching(/^email:/), expect.stringMatching(/^password:/)]));
  });

  it("locks out an IP after 10 failed attempts, with Retry-After", async () => {
    const from = ip();
    for (let i = 0; i < 10; i++) {
      const r = await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: `x${i}@example.test`, password: "bad" });
      expect(r.status).toBe(401);
    }
    const locked = await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: user.email, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toMatch(/Too many sign-in attempts/);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("locks out an email after 10 failed attempts from different IPs", async () => {
    for (let i = 0; i < 10; i++) {
      await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: user.email, password: "bad" });
    }
    const locked = await request(app).post("/api/auth/login").set("cf-connecting-ip", ip()).send({ email: user.email, password: PASSWORD });
    expect(locked.status).toBe(429);
  });

  it("clears the failure count after a successful sign-in", async () => {
    const from = ip();
    for (let i = 0; i < 9; i++) await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: user.email, password: "bad" });
    expect((await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: user.email, password: PASSWORD })).status).toBe(200);
    for (let i = 0; i < 9; i++) await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: user.email, password: "bad" });
    expect((await request(app).post("/api/auth/login").set("cf-connecting-ip", from).send({ email: user.email, password: PASSWORD })).status).toBe(200);
  });
});

describe("sessions", () => {
  it("accepts the session cookie and a Bearer token, and returns the user and org", async () => {
    const org = await createOrg("Acme Books");
    const user = await createUser(org.id, "viewer");
    for (const headers of [cookie(user), bearer(user)]) {
      const res = await request(app).get("/api/auth/me").set(headers);
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ sub: user.id, orgId: org.id, role: "viewer", email: user.email });
      expect(res.body.org).toMatchObject({ id: org.id, name: "Acme Books" });
    }
  });

  it("rejects a request with no session", async () => {
    const res = await request(app).get("/api/auth/me");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Not signed in" });
  });

  it("rejects a forged or expired token", async () => {
    const org = await createOrg();
    const user = await createUser(org.id, "admin");
    const claims = { sub: user.id, orgId: org.id, role: "admin", email: user.email, name: user.name };
    const forged = jwt.sign(claims, "wrong-secret");
    const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET!);
    for (const token of [forged, expired, "garbage"]) {
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "Session expired" });
    }
  });

  it("rejects the token of a removed user immediately", async () => {
    const org = await createOrg();
    const user = await createUser(org.id, "reviewer");
    const headers = cookie(user);
    await prisma.user.delete({ where: { id: user.id } });
    const res = await request(app).get("/api/auth/me").set(headers);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Account no longer exists" });
  });

  it("applies a role change immediately, ignoring the role in the token", async () => {
    const org = await createOrg();
    const user = await createUser(org.id, "admin");
    const headers = cookie(user); // token still says admin
    await prisma.user.update({ where: { id: user.id }, data: { role: "viewer" } });
    expect((await request(app).get("/api/auth/me").set(headers)).body.user.role).toBe("viewer");
    const res = await request(app).get("/api/users").set(headers);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/^Your account is a viewer; this needs admin/);
  });

  it("rejects a token whose org doesn't match the user's org", async () => {
    const org = await createOrg();
    const other = await createOrg();
    const user = await createUser(org.id, "admin");
    const token = tokenFor({ ...user, orgId: other.id });
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(401);
  });

  it("logs out by clearing the cookie", async () => {
    const res = await request(app).post("/api/auth/logout");
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"][0]).toMatch(/^ae_token=;.*Expires=Thu, 01 Jan 1970/);
  });
});

describe("health endpoints (public)", () => {
  it("GET /api/healthz is a plain liveness probe", async () => {
    expect((await request(app).get("/api/healthz")).body).toEqual({ ok: true });
  });

  it("GET /api/health reports DB, LLM models, queue and Gmail status", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      db: true,
      llm: { ok: true, provider: "ollama", model: "qwen2.5:7b", modelAvailable: true, visionAvailable: true },
      queue: { pending: 0, active: 0 },
      gmailConfigured: false,
    });
  });

  it("GET /api/health reports a missing model and an unreachable LLM", async () => {
    const small = await startFakeLLM({ models: ["llama3.1:8b"] });
    config.llm.baseUrl = small.url;
    expect((await request(app).get("/api/health")).body.llm).toMatchObject({ ok: true, modelAvailable: false, visionAvailable: false });
    await small.close();
    config.llm.baseUrl = "http://127.0.0.1:9";
    expect((await request(app).get("/api/health")).body.llm).toMatchObject({ ok: false, models: [] });
    config.llm.baseUrl = llm.url;
  });
});
