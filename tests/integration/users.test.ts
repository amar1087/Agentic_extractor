// tests/integration/users.test.ts
// PURPOSE: The Users screen API: admin-only user management and its guard rails.

import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/server/app.js";
import { verifyPassword } from "../../src/auth/session.js";
import { cookie, createOrg, createOrgWithRoles, createUser, PASSWORD, prisma, resetDb } from "../helpers/db.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
beforeEach(async () => {
  await resetDb();
  ctx = await createOrgWithRoles();
});

const asAdmin = () => ctx.as.admin;

describe("Users screen (admin only)", () => {
  it("lists the org's users without password hashes, oldest first", async () => {
    const res = await request(app).get("/api/users").set(asAdmin());
    expect(res.status).toBe(200);
    expect(res.body.map((u: { id: string }) => u.id)).toEqual([ctx.admin.id, ctx.reviewer.id, ctx.viewer.id]);
    expect(Object.keys(res.body[0]).sort()).toEqual(["createdAt", "email", "id", "name", "role"]);
  });

  describe("add user", () => {
    it("creates a user who can then sign in; email is stored lowercase", async () => {
      const res = await request(app).post("/api/users").set(asAdmin()).send({ email: "New.Person@Example.test", name: " New Person ", role: "reviewer", password: "long-enough-pw" });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email: "new.person@example.test", name: "New Person", role: "reviewer" });
      expect(res.body).not.toHaveProperty("passwordHash");
      const login = await request(app).post("/api/auth/login").send({ email: "new.person@example.test", password: "long-enough-pw" });
      expect(login.status).toBe(200);
    });

    it.each([
      ["in the same org", () => Promise.resolve(ctx.viewer.email)],
      ["in another org", async () => (await createUser((await createOrg("Other Org")).id, "viewer")).email],
    ])("rejects a duplicate email (case-insensitive) %s", async (_label, existingEmail) => {
      const email = (await existingEmail()).toUpperCase();
      const res = await request(app).post("/api/users").set(asAdmin()).send({ email, name: "Dup", role: "viewer", password: "long-enough-pw" });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("A user with that email already exists");
    });

    it.each([
      [{ email: "a@b.test", name: "A", role: "viewer", password: "short" }, "password"],
      [{ email: "nope", name: "A", role: "viewer", password: "long-enough-pw" }, "email"],
      [{ email: "a@b.test", name: "  ", role: "viewer", password: "long-enough-pw" }, "name"],
      [{ email: "a@b.test", name: "A", role: "superuser", password: "long-enough-pw" }, "role"],
    ])("validates %j", async (body, field) => {
      const res = await request(app).post("/api/users").set(asAdmin()).send(body);
      expect(res.status).toBe(400);
      expect(res.body.issues.join()).toContain(`${field}:`);
    });
  });

  describe("change user", () => {
    it("renames and changes role", async () => {
      const res = await request(app).patch(`/api/users/${ctx.viewer.id}`).set(asAdmin()).send({ name: "Promoted", role: "reviewer" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ name: "Promoted", role: "reviewer" });
    });

    it("resets a password: the new one works and the old one doesn't", async () => {
      await request(app).patch(`/api/users/${ctx.reviewer.id}`).set(asAdmin()).send({ password: "brand-new-password" }).expect(200);
      const row = await prisma.user.findUniqueOrThrow({ where: { id: ctx.reviewer.id } });
      expect(verifyPassword("brand-new-password", row.passwordHash)).toBe(true);
      expect(verifyPassword(PASSWORD, row.passwordHash)).toBe(false);
    });

    it("rejects a short new password", async () => {
      expect((await request(app).patch(`/api/users/${ctx.reviewer.id}`).set(asAdmin()).send({ password: "short" })).status).toBe(400);
    });

    it("won't demote the last admin", async () => {
      const res = await request(app).patch(`/api/users/${ctx.admin.id}`).set(asAdmin()).send({ role: "reviewer" });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("The organisation needs at least one admin");
    });

    it("demotes an admin when another admin remains", async () => {
      const second = await createUser(ctx.org.id, "admin");
      const res = await request(app).patch(`/api/users/${ctx.admin.id}`).set(cookie(second)).send({ role: "viewer" });
      expect(res.status).toBe(200);
      // the demoted admin loses access on their very next request
      expect((await request(app).get("/api/users").set(asAdmin())).status).toBe(403);
    });

    it("404s for an unknown user", async () => {
      expect((await request(app).patch("/api/users/nope").set(asAdmin()).send({ name: "X" })).status).toBe(404);
    });
  });

  describe("remove user", () => {
    it("removes a user and their session stops working", async () => {
      const viewerSession = ctx.as.viewer;
      expect((await request(app).delete(`/api/users/${ctx.viewer.id}`).set(asAdmin())).body).toEqual({ ok: true });
      expect((await request(app).get("/api/auth/me").set(viewerSession)).status).toBe(401);
    });

    it("won't let an admin remove themselves", async () => {
      const res = await request(app).delete(`/api/users/${ctx.admin.id}`).set(asAdmin());
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("You can't remove your own account");
    });

    it("removes another admin when one remains", async () => {
      const second = await createUser(ctx.org.id, "admin");
      expect((await request(app).delete(`/api/users/${second.id}`).set(asAdmin())).status).toBe(200);
    });
  });
});
