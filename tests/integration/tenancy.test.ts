// tests/integration/tenancy.test.ts
// PURPOSE: Tenant isolation: one org can never read or change another org's
// data, including over the live event stream.

// Multi-tenancy: every query is scoped by the org in the verified JWT. A user in
// org B must not read or change anything in org A, even with A's ids.

import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { publish } from "../../src/events/bus.js";
import { app } from "../../src/server/app.js";
import { createCheckpoint, createJob, createLedgerInvoice, createOrgWithRoles, prisma, resetDb } from "../helpers/db.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let A: Awaited<ReturnType<typeof createOrgWithRoles>>;
let B: Awaited<ReturnType<typeof createOrgWithRoles>>;
let aJob: { id: string }, aInvoice: { id: string }, aVendor: { id: string };

beforeAll(async () => {
  await resetDb();
  A = await createOrgWithRoles("Org A");
  B = await createOrgWithRoles("Org B");
  aJob = await createJob(A.org.id, { status: "AWAITING_REVIEW" });
  await createCheckpoint(A.org.id, aJob.id);
  aInvoice = await createLedgerInvoice(A.org.id, { vendorName: "A Only Vendor" });
  aVendor = await prisma.vendorWhitelist.create({ data: { orgId: A.org.id, vendorName: "A Only Vendor", approvedBy: "seed" } });
});

describe("org B can't see org A's data", () => {
  it.each([
    ["/api/jobs"], ["/api/review"], ["/api/invoices"], ["/api/vendors"], ["/api/users"], ["/api/reminders"], ["/api/events/recent"],
  ])("%s lists nothing from org A", async (path) => {
    const res = await request(app).get(path).set(B.as.admin);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${aJob.id}|${aInvoice.id}|A Only Vendor|${A.admin.email}`));
  });

  it.each([
    () => `/api/jobs/${aJob.id}`,
    () => `/api/jobs/${aJob.id}/file`,
    () => `/api/review/${aJob.id}`,
    () => `/api/invoices/${aInvoice.id}`,
  ])("GET %s → 404", async (path) => {
    expect((await request(app).get(path()).set(B.as.admin)).status).toBe(404);
  });

  it("stats only count the caller's org", async () => {
    const res = await request(app).get("/api/stats").set(B.as.admin);
    expect(res.body.jobs.total).toBe(0);
    expect(res.body.payables.outstandingCents).toBe(0);
  });
});

describe("org B can't change org A's data", () => {
  it("can't decide org A's review", async () => {
    const res = await request(app).post(`/api/review/${aJob.id}/decision`).set(B.as.admin).send({ action: "REJECT" });
    expect(res.status).toBe(404);
    expect((await prisma.checkpoint.findUniqueOrThrow({ where: { jobId: aJob.id } })).resolvedAt).toBeNull();
  });

  it("can't mark org A's invoice paid or send its reminder", async () => {
    expect((await request(app).post(`/api/invoices/${aInvoice.id}/payment`).set(B.as.admin).send({ status: "PAID" })).status).toBe(404);
    expect((await request(app).post(`/api/invoices/${aInvoice.id}/remind`).set(B.as.admin)).status).toBe(404);
    expect((await prisma.extractedInvoice.findUniqueOrThrow({ where: { id: aInvoice.id } })).paymentStatus).toBe("UNPAID");
  });

  it("can't retry org A's job", async () => {
    expect((await request(app).post(`/api/jobs/${aJob.id}/retry`).set(B.as.admin)).status).toBe(404);
  });

  it("can't remove org A's vendor", async () => {
    expect((await request(app).delete(`/api/vendors/${aVendor.id}`).set(B.as.admin)).status).toBe(404);
    expect(await prisma.vendorWhitelist.count({ where: { id: aVendor.id } })).toBe(1);
  });

  it("can't rename, demote or remove org A's users", async () => {
    expect((await request(app).patch(`/api/users/${A.admin.id}`).set(B.as.admin).send({ role: "viewer" })).status).toBe(404);
    expect((await request(app).delete(`/api/users/${A.reviewer.id}`).set(B.as.admin)).status).toBe(404);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: A.admin.id } })).role).toBe("admin");
  });

  it("ignores an orgId smuggled into the body", async () => {
    const res = await request(app).post("/api/vendors").set(B.as.admin).send({ vendorName: "Smuggled", orgId: A.org.id });
    expect(res.status).toBe(201);
    expect(res.body.orgId).toBe(B.org.id);
  });

  it("puts users created by org B's admin in org B", async () => {
    const res = await request(app).post("/api/users").set(B.as.admin).send({ email: "b-new@example.test", name: "B New", role: "viewer", password: "long-enough-pw", orgId: A.org.id });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: res.body.id } })).orgId).toBe(B.org.id);
  });
});

describe("live event stream (SSE)", () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("only delivers the subscriber's own org's events", async () => {
    const ac = new AbortController();
    const res = await fetch(`${base}/api/events/stream`, { headers: B.as.viewer, signal: ac.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const readUntil = async (needle: string) => {
      while (!received.includes(needle)) received += decoder.decode((await reader.read()).value);
    };
    await readUntil(": connected");
    publish({ type: "job-updated", orgId: A.org.id, jobId: "secret-a-job", status: "RUNNING" });
    publish({ type: "job-updated", orgId: B.org.id, jobId: "b-job", status: "RUNNING" });
    await readUntil("b-job");
    expect(received).not.toContain("secret-a-job");
    ac.abort();
  });
});
