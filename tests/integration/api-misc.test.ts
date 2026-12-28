// tests/integration/api-misc.test.ts
// PURPOSE: The remaining dashboard APIs (jobs, payables, vendors, settings,
// reminders, mailbox, stats) against a real database.

// Jobs, payables, vendors, settings, reminders page, mailbox and dashboard stats
import fs from "fs/promises";
import path from "path";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config.js";
import { enqueueJob } from "../../src/queue/queue.js";
import { app } from "../../src/server/app.js";
import { createCheckpoint, createJob, createLedgerInvoice, createOrgWithRoles, prisma, resetDb } from "../helpers/db.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
const DAY = 86_400_000;
beforeEach(async () => {
  await resetDb();
  vi.mocked(enqueueJob).mockClear();
  ctx = await createOrgWithRoles();
});

describe("jobs (agent runs)", () => {
  it("lists jobs newest first, filtered by status, without file paths", async () => {
    const a = await createJob(ctx.org.id, { status: "COMPLETE" });
    const b = await createJob(ctx.org.id, { status: "FAILED" });
    const all = await request(app).get("/api/jobs").set(ctx.as.viewer);
    expect(all.body.map((j: { id: unknown }) => j.id)).toEqual([b.id, a.id]);
    expect(all.body[0]).not.toHaveProperty("filePath");
    const failed = await request(app).get("/api/jobs?status=FAILED").set(ctx.as.viewer);
    expect(failed.body.map((j: { id: unknown }) => j.id)).toEqual([b.id]);
  });

  it("shows one job with its events, checkpoint and a text preview, hiding the file path", async () => {
    const file = path.join(config.storageDir, "preview.txt");
    await fs.mkdir(config.storageDir, { recursive: true });
    await fs.writeFile(file, "INVOICE preview text");
    const job = await createJob(ctx.org.id, { filePath: file });
    await createCheckpoint(ctx.org.id, job.id);
    const res = await request(app).get(`/api/jobs/${job.id}`).set(ctx.as.viewer);
    expect(res.body).toMatchObject({ id: job.id, textPreview: "INVOICE preview text", checkpoint: { jobId: job.id }, events: [] });
    expect(res.body).not.toHaveProperty("filePath");
  });

  it("serves the stored file with its MIME type, 404 when there is none", async () => {
    const file = path.resolve(config.storageDir, "doc.txt");
    await fs.writeFile(file, "stored bytes");
    const job = await createJob(ctx.org.id, { filePath: file });
    const res = await request(app).get(`/api/jobs/${job.id}/file`).set(ctx.as.viewer);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.text).toBe("stored bytes");
    const none = await createJob(ctx.org.id);
    expect((await request(app).get(`/api/jobs/${none.id}/file`).set(ctx.as.viewer)).status).toBe(404);
  });

  it("retries a FAILED job from scratch", async () => {
    const job = await createJob(ctx.org.id, { status: "FAILED" });
    await prisma.ingestionJob.update({ where: { id: job.id }, data: { retryCount: 3, errors: ["boom"] } });
    expect((await request(app).post(`/api/jobs/${job.id}/retry`).set(ctx.as.reviewer)).body).toEqual({ ok: true });
    expect(await prisma.ingestionJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "QUEUED", retryCount: 0, errors: [] });
    expect(enqueueJob).toHaveBeenCalledWith(job.id);
  });

  it("only retries failed jobs", async () => {
    const job = await createJob(ctx.org.id, { status: "COMPLETE" });
    const res = await request(app).post(`/api/jobs/${job.id}/retry`).set(ctx.as.reviewer);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Only failed jobs can be retried");
  });
});

describe("payables (invoices)", () => {
  it("lists invoices by due date with overdue flags and searches vendor or ref", async () => {
    const overdue = await createLedgerInvoice(ctx.org.id, { vendorName: "Globex Logistics", invoiceRef: "GLX-1", dueDate: new Date(Date.now() - 9 * DAY) });
    const later = await createLedgerInvoice(ctx.org.id, { vendorName: "Northwind", invoiceRef: "NW-7", dueDate: new Date(Date.now() + 5 * DAY) });
    const res = await request(app).get("/api/invoices").set(ctx.as.viewer);
    expect(res.body.map((i: { id: unknown }) => i.id)).toEqual([overdue.id, later.id]);
    expect(res.body[0]).toMatchObject({ daysFromDue: 9, isOverdue: true });
    expect(res.body[1]).toMatchObject({ daysFromDue: -5, isOverdue: false });

    expect((await request(app).get("/api/invoices?q=globex").set(ctx.as.viewer)).body.map((i: { id: unknown }) => i.id)).toEqual([overdue.id]);
    expect((await request(app).get("/api/invoices?q=nw-").set(ctx.as.viewer)).body.map((i: { id: unknown }) => i.id)).toEqual([later.id]);
  });

  it("filters by payment status", async () => {
    const paid = await createLedgerInvoice(ctx.org.id, { paymentStatus: "PAID" });
    await createLedgerInvoice(ctx.org.id);
    expect((await request(app).get("/api/invoices?payment=PAID").set(ctx.as.viewer)).body.map((i: { id: unknown }) => i.id)).toEqual([paid.id]);
  });

  it("marks an invoice paid and unpaid; a paid invoice is never overdue", async () => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: new Date(Date.now() - 3 * DAY) });
    const paid = await request(app).post(`/api/invoices/${inv.id}/payment`).set(ctx.as.reviewer).send({ status: "PAID" });
    expect(paid.body).toMatchObject({ paymentStatus: "PAID", isOverdue: false });
    expect(paid.body.paidAt).toBeTruthy();
    const unpaid = await request(app).post(`/api/invoices/${inv.id}/payment`).set(ctx.as.reviewer).send({ status: "UNPAID" });
    expect(unpaid.body).toMatchObject({ paymentStatus: "UNPAID", paidAt: null, isOverdue: true });
    expect((await request(app).post(`/api/invoices/${inv.id}/payment`).set(ctx.as.reviewer).send({ status: "MAYBE" })).status).toBe(400);
  });

  it("404s an unknown invoice", async () => {
    expect((await request(app).get("/api/invoices/nope").set(ctx.as.viewer)).status).toBe(404);
  });
});

describe("vendors (whitelist)", () => {
  it("adds, updates the tax id of, lists with totals, and removes a vendor", async () => {
    const add = await request(app).post("/api/vendors").set(ctx.as.admin).send({ vendorName: "  Acme Corporation ", taxId: "11-111" });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ vendorName: "Acme Corporation", taxId: "11-111", approvedBy: ctx.admin.email });
    const again = await request(app).post("/api/vendors").set(ctx.as.admin).send({ vendorName: "Acme Corporation", taxId: "" });
    expect(again.body).toMatchObject({ id: add.body.id, taxId: null });

    await createLedgerInvoice(ctx.org.id, { vendorName: "ACME CORPORATION", grandTotalCents: 500 });
    await createLedgerInvoice(ctx.org.id, { vendorName: "Acme Corporation", grandTotalCents: 700 });
    const list = await request(app).get("/api/vendors").set(ctx.as.viewer);
    expect(list.body[0]).toMatchObject({ vendorName: "Acme Corporation", invoiceCount: 2, totalCents: 1200 });

    expect((await request(app).delete(`/api/vendors/${add.body.id}`).set(ctx.as.admin)).body).toEqual({ ok: true });
    expect((await request(app).delete(`/api/vendors/${add.body.id}`).set(ctx.as.admin)).status).toBe(404);
  });

  it("requires a name", async () => {
    expect((await request(app).post("/api/vendors").set(ctx.as.admin).send({ vendorName: "  " })).status).toBe(400);
  });
});

describe("settings (tenant config)", () => {
  it("creates defaults on first read", async () => {
    const res = await request(app).get("/api/config").set(ctx.as.viewer);
    expect(res.body).toMatchObject({ orgId: ctx.org.id, maxRetries: 2, reviewTimeoutHours: 72, autoVerifyVendors: false, reminderOffsetsDays: [-3, 0, 7], remindersEnabled: true });
  });

  it("saves a partial update", async () => {
    const res = await request(app).put("/api/config").set(ctx.as.admin).send({ maxRetries: 0, requireDueDate: true, reviewWebhookUrl: "", supportedCurrencies: ["USD", "EUR"] });
    expect(res.body).toMatchObject({ maxRetries: 0, requireDueDate: true, reviewWebhookUrl: null, supportedCurrencies: ["USD", "EUR"], reviewTimeoutHours: 72 });
  });

  it.each([
    { maxRetries: 6 },
    { reviewTimeoutHours: 0 },
    { reviewerEmails: ["not-email"] },
    { reviewWebhookUrl: "ftp//bad" },
    { reminderOffsetsDays: [] },
    { reminderOffsetsDays: [200] },
    { defaultCurrency: "DOLLARS" },
  ])("rejects %j", async (body) => {
    expect((await request(app).put("/api/config").set(ctx.as.admin).send(body)).status).toBe(400);
  });
});

describe("reminders page", () => {
  it("shows each unpaid invoice's next reminder stage", async () => {
    const dueToday = await createLedgerInvoice(ctx.org.id, { invoiceRef: "DUE-TODAY", dueDate: new Date() });
    const inTen = await createLedgerInvoice(ctx.org.id, { invoiceRef: "IN-TEN", dueDate: new Date(Date.now() + 10 * DAY) });
    const longOverdue = await createLedgerInvoice(ctx.org.id, { invoiceRef: "OLD", dueDate: new Date(Date.now() - 30 * DAY) });
    await prisma.reminder.create({ data: { orgId: ctx.org.id, invoiceId: longOverdue.id, offsetDays: 7, kind: "OVERDUE", channel: "PREVIEW", recipients: [], subject: "s", body: "b", status: "DRAFTED" } });
    await createLedgerInvoice(ctx.org.id, { invoiceRef: "PAID", paymentStatus: "PAID", dueDate: new Date() });

    const res = await request(app).get("/api/reminders").set(ctx.as.viewer);
    expect(res.body).toMatchObject({ channel: "PREVIEW", enabled: true, offsets: [-3, 0, 7] });
    const byRef = Object.fromEntries(res.body.schedule.map((s: { invoiceRef: string }) => [s.invoiceRef, s]));
    expect(byRef["DUE-TODAY"]).toMatchObject({ invoiceId: dueToday.id, offsetDays: 0, readyNow: true });
    expect(byRef["IN-TEN"]).toMatchObject({ invoiceId: inTen.id, offsetDays: -3, readyNow: false });
    expect(byRef.OLD).toBeUndefined(); // final stage already sent
    expect(byRef.PAID).toBeUndefined();
    expect(res.body.reminders).toHaveLength(1);
  });
});

describe("mailbox (Gmail)", () => {
  it("reports Gmail as not configured and refuses to connect", async () => {
    expect((await request(app).get("/api/mailbox").set(ctx.as.viewer)).body).toEqual({ configured: false, connection: null, pollMinutes: 5 });
    const res = await request(app).post("/api/mailbox/connect").set(ctx.as.admin);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/GOOGLE_CLIENT_ID/);
  });

  it("explains why sync can't run", async () => {
    const res = await request(app).post("/api/mailbox/sync").set(ctx.as.reviewer);
    expect(res.body).toMatchObject({ imported: 0, connected: false, reason: "not_configured" });
  });

  it("shows a connection without its token, and disconnects", async () => {
    await prisma.mailboxConnection.create({ data: { orgId: ctx.org.id, provider: "gmail", emailAddress: "ap@org.test", refreshTokenEnc: "secret", canSend: true } });
    const res = await request(app).get("/api/mailbox").set(ctx.as.viewer);
    expect(res.body.connection).toMatchObject({ provider: "gmail", emailAddress: "ap@org.test", status: "ACTIVE", canSend: true });
    expect(JSON.stringify(res.body)).not.toContain("secret");
    await request(app).delete("/api/mailbox").set(ctx.as.admin).expect(200);
    expect(await prisma.mailboxConnection.count({ where: { orgId: ctx.org.id } })).toBe(0);
  });
});

describe("dashboard stats", () => {
  it("computes payables, aging buckets and success rate", async () => {
    await createLedgerInvoice(ctx.org.id, { grandTotalCents: 1000, dueDate: new Date(Date.now() + 3 * DAY) }); // due soon
    await createLedgerInvoice(ctx.org.id, { grandTotalCents: 2000, dueDate: new Date(Date.now() - 10 * DAY) }); // 1–30
    await createLedgerInvoice(ctx.org.id, { grandTotalCents: 4000, dueDate: new Date(Date.now() - 100 * DAY) }); // 90+
    await createLedgerInvoice(ctx.org.id, { grandTotalCents: 9999, currency: "EUR" });
    await createLedgerInvoice(ctx.org.id, { grandTotalCents: 5000, paymentStatus: "PAID" });
    await createJob(ctx.org.id, { status: "COMPLETE" });
    await createJob(ctx.org.id, { status: "COMPLETE" });
    await createJob(ctx.org.id, { status: "FAILED" });
    await createJob(ctx.org.id, { status: "AWAITING_REVIEW" });

    const { body } = await request(app).get("/api/stats").set(ctx.as.viewer);
    expect(body.jobs).toEqual({ total: 4, byStatus: { COMPLETE: 2, FAILED: 1, AWAITING_REVIEW: 1 } });
    expect(body.payables).toMatchObject({
      currency: "USD", outstandingCents: 7000, openCount: 3, otherCurrencies: ["EUR"],
      overdueCents: 6000, overdueCount: 2, dueSoonCents: 1000, dueSoonCount: 1,
    });
    expect(body.aging.map((a: { cents: unknown }) => a.cents)).toEqual([1000, 2000, 0, 0, 4000]);
    expect(body.metrics.successRate).toBeCloseTo(2 / 3);
    expect(body.throughput).toHaveLength(14);
    expect(body.throughput.at(-1)).toMatchObject({ complete: 2, review: 1, failed: 1 });
  });
});
