// tests/integration/permissions.test.ts
// PURPOSE: The role matrix: what reviewers (demo testers) and viewers may and
// may not do; admins are covered by every other suite.

// Role matrix for every /api route: admin manages everything; reviewer (the demo
// tester login) can upload, review, mark paid and send reminders but can't see or
// edit users, or change settings, vendors or the mailbox; viewer is read-only.

import fs from "fs/promises";
import os from "os";
import path from "path";
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../src/server/app.js";
import { createCheckpoint, createJob, createLedgerInvoice, createOrgWithRoles, resetDb } from "../helpers/db.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

type Role = "admin" | "reviewer" | "viewer";
const ALL: Role[] = ["admin", "reviewer", "viewer"];
const EDITORS: Role[] = ["admin", "reviewer"];
const ADMIN: Role[] = ["admin"];

let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
let invoiceId: string;
let jobId: string;
let n = 0;

beforeAll(async () => {
  await resetDb();
  ctx = await createOrgWithRoles();
  invoiceId = (await createLedgerInvoice(ctx.org.id)).id;
  const filePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "perm-")), "invoice.txt");
  await fs.writeFile(filePath, "INVOICE for the role matrix");
  jobId = (await createJob(ctx.org.id, { status: "AWAITING_REVIEW", filePath })).id;
  await createCheckpoint(ctx.org.id, jobId);
});

// Bodies are built per call so each allowed request is valid and unique. Allowed
// requests must succeed (2xx) unless `status` names the answer for a missing record.
const routes: { method: "get" | "post" | "put" | "patch" | "delete"; path: () => string; body?: () => object; allowed: Role[]; status?: number }[] = [
  { method: "get", path: () => "/api/auth/me", allowed: ALL },
  { method: "get", path: () => "/api/stats", allowed: ALL },
  { method: "get", path: () => "/api/events/recent", allowed: ALL },
  { method: "get", path: () => "/api/jobs", allowed: ALL },
  { method: "get", path: () => `/api/jobs/${jobId}`, allowed: ALL },
  { method: "get", path: () => `/api/jobs/${jobId}/file`, allowed: ALL },
  { method: "get", path: () => "/api/review", allowed: ALL },
  { method: "get", path: () => `/api/review/${jobId}`, allowed: ALL },
  { method: "get", path: () => "/api/invoices", allowed: ALL },
  { method: "get", path: () => `/api/invoices/${invoiceId}`, allowed: ALL },
  { method: "get", path: () => "/api/reminders", allowed: ALL },
  { method: "get", path: () => "/api/vendors", allowed: ALL },
  { method: "get", path: () => "/api/config", allowed: ALL },
  { method: "get", path: () => "/api/mailbox", allowed: ALL },
  { method: "get", path: () => "/api/samples", allowed: ALL },

  { method: "post", path: () => "/api/ingest", body: () => ({ text: `INVOICE permission test ${++n}` }), allowed: EDITORS },
  { method: "post", path: () => "/api/samples/1-northwind-cloud.txt/ingest", allowed: EDITORS },
  { method: "post", path: () => "/api/jobs/missing-job/retry", allowed: EDITORS, status: 404 },
  { method: "post", path: () => "/api/review/missing-job/decision", body: () => ({ action: "REJECT" }), allowed: EDITORS, status: 404 },
  { method: "post", path: () => `/api/invoices/${invoiceId}/payment`, body: () => ({ status: "UNPAID" }), allowed: EDITORS },
  { method: "post", path: () => "/api/invoices/missing/remind", allowed: EDITORS, status: 404 },
  { method: "post", path: () => "/api/reminders/run", allowed: EDITORS },
  { method: "post", path: () => "/api/mailbox/sync", allowed: EDITORS },

  { method: "post", path: () => "/api/vendors", body: () => ({ vendorName: `Vendor ${++n}` }), allowed: ADMIN },
  { method: "delete", path: () => "/api/vendors/missing", allowed: ADMIN, status: 404 },
  { method: "put", path: () => "/api/config", body: () => ({ maxRetries: 2 }), allowed: ADMIN },
  { method: "post", path: () => "/api/mailbox/connect", allowed: ADMIN, status: 400 }, // Google OAuth isn't configured in tests
  { method: "delete", path: () => "/api/mailbox", allowed: ADMIN },
  { method: "get", path: () => "/api/users", allowed: ADMIN },
  { method: "post", path: () => "/api/users", body: () => ({ email: `new${++n}@example.test`, name: "New", role: "viewer", password: "long-enough-pw" }), allowed: ADMIN },
  { method: "patch", path: () => `/api/users/${ctx.viewer.id}`, body: () => ({ name: "Renamed Viewer" }), allowed: ADMIN },
  { method: "delete", path: () => "/api/users/missing-user", allowed: ADMIN, status: 404 },
];

describe.each(routes)("$method $path", (route) => {
  it.each(ALL)("as %s", async (role) => {
    let req = request(app)[route.method](route.path()).set(ctx.as[role]);
    if (route.body) req = req.send(route.body());
    const res = await req;
    if (route.allowed.includes(role)) {
      if (route.status) expect(res.status, JSON.stringify(res.body)).toBe(route.status);
      else expect([200, 201, 202, 204], `${res.status} ${JSON.stringify(res.body)}`).toContain(res.status);
    } else {
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(`Your account is a ${role}; this needs ${route.allowed.join(" or ")}. Ask an admin to change your role on the Users page.`);
    }
  });
});

describe("reviewers (demo testers)", () => {
  it("can't list users, so they never see admin accounts", async () => {
    const res = await request(app).get("/api/users").set(ctx.as.reviewer);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(ctx.admin.email);
  });

  it("can't promote themselves or demote, rename, reset or remove an admin", async () => {
    const attempts = [
      request(app).patch(`/api/users/${ctx.reviewer.id}`).set(ctx.as.reviewer).send({ role: "admin" }),
      request(app).patch(`/api/users/${ctx.admin.id}`).set(ctx.as.reviewer).send({ role: "viewer" }),
      request(app).patch(`/api/users/${ctx.admin.id}`).set(ctx.as.reviewer).send({ name: "Hacked" }),
      request(app).patch(`/api/users/${ctx.admin.id}`).set(ctx.as.reviewer).send({ password: "new-password-123" }),
      request(app).delete(`/api/users/${ctx.admin.id}`).set(ctx.as.reviewer),
      request(app).post("/api/users").set(ctx.as.reviewer).send({ email: "evil@example.test", name: "Evil", role: "admin", password: "long-enough-pw" }),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(403);
  });

  it("can upload an invoice", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.reviewer).attach("file", Buffer.from("INVOICE from reviewer upload"), { filename: "r.txt", contentType: "text/plain" });
    expect(res.status).toBe(201);
    expect(res.body.job).toMatchObject({ source: "UPLOAD", status: "QUEUED" });
  });
});

describe("viewers", () => {
  it("can't upload", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.viewer).send({ text: "INVOICE from a viewer" });
    expect(res.status).toBe(403);
  });
});
