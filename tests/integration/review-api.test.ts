// tests/integration/review-api.test.ts
// PURPOSE: The human review queue and the decision endpoint that resumes a job.

import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueResume } from "../../src/queue/queue.js";
import { app } from "../../src/server/app.js";
import { createCheckpoint, createJob, createOrgWithRoles, prisma, resetDb } from "../helpers/db.js";
import { makeInvoice } from "../helpers/invoice.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
beforeEach(async () => {
  await resetDb();
  vi.mocked(enqueueResume).mockClear();
  ctx = await createOrgWithRoles();
});

async function pendingReview(snapshot: unknown = { extracted: makeInvoice(), errors: ['Vendor "Acme" is not on the whitelist'] }, extra = {}) {
  const job = await createJob(ctx.org.id, { status: "AWAITING_REVIEW" });
  await createCheckpoint(ctx.org.id, job.id, { snapshot, ...extra });
  return job;
}
const decide = (jobId: string, body: object, as = ctx.as.reviewer) => request(app).post(`/api/review/${jobId}/decision`).set(as).send(body);

describe("review queue", () => {
  it("GET /api/review lists unresolved reviews oldest first, with their job", async () => {
    const first = await pendingReview();
    const second = await pendingReview();
    const done = await pendingReview(undefined, { resolvedAt: new Date() });
    const res = await request(app).get("/api/review").set(ctx.as.viewer);
    expect(res.body.map((r: { jobId: unknown }) => r.jobId)).toEqual([first.id, second.id]);
    expect(res.body.map((r: { jobId: unknown }) => r.jobId)).not.toContain(done.id);
    expect(res.body[0].job).toMatchObject({ id: first.id, fileName: "test.txt", status: "AWAITING_REVIEW" });
  });

  it("GET /api/review/:jobId returns the checkpoint, 404 when there is none", async () => {
    const job = await pendingReview();
    expect((await request(app).get(`/api/review/${job.id}`).set(ctx.as.viewer)).body).toMatchObject({ jobId: job.id, reason: "UNKNOWN_VENDOR" });
    expect((await request(app).get("/api/review/nope").set(ctx.as.viewer)).status).toBe(404);
  });
});

describe("POST /api/review/:jobId/decision", () => {
  it.each(["APPROVE", "REJECT", "APPROVE_AND_WHITELIST"])("queues a %s decision for the graph, signed by the reviewer", async (action) => {
    const job = await pendingReview();
    const res = await decide(job.id, { action, reason: "checked with AP" });
    expect(res.body).toEqual({ ok: true });
    expect(enqueueResume).toHaveBeenCalledWith(job.id, { action, reason: "checked with AP", corrected: undefined, decidedBy: ctx.reviewer.email });
    const event = await prisma.agentEvent.findFirstOrThrow({ where: { jobId: job.id, outcome: "DECISION" } });
    expect(event.message).toBe(`${ctx.reviewer.name} chose ${action.replace(/_/g, " ").toLowerCase()}`);
  });

  it("passes a Zod-validated correction to the graph", async () => {
    const job = await pendingReview();
    const corrected = makeInvoice({ totals: { tax: 125 } });
    await decide(job.id, { action: "APPROVE", corrected }).expect(200);
    expect(vi.mocked(enqueueResume).mock.calls[0][1].corrected).toEqual(corrected);
    expect((await prisma.agentEvent.findFirstOrThrow({ where: { jobId: job.id } })).message).toMatch(/with corrections$/);
  });

  it("rejects an invalid correction with the field problems", async () => {
    const job = await pendingReview();
    const bad = makeInvoice();
    const res = await decide(job.id, { action: "APPROVE", corrected: { ...bad, totals: { ...bad.totals, grandTotal: "lots" } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Corrected invoice is invalid");
    expect(res.body.issues[0]).toMatch(/^totals\.grandTotal:/);
    expect(enqueueResume).not.toHaveBeenCalled();
  });

  it("won't approve when nothing was extracted and no correction is given", async () => {
    const job = await pendingReview({ extracted: null, errors: ["EXTRACT error: LLM down"] });
    const res = await decide(job.id, { action: "APPROVE" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Nothing was extracted — enter the invoice fields to approve it");
  });

  it("approves an empty extraction when the reviewer types the fields in", async () => {
    const job = await pendingReview({ extracted: null, errors: [] });
    expect((await decide(job.id, { action: "APPROVE", corrected: makeInvoice() })).status).toBe(200);
  });

  it("allows rejecting an empty extraction", async () => {
    const job = await pendingReview({ extracted: null, errors: [] });
    expect((await decide(job.id, { action: "REJECT" })).status).toBe(200);
  });

  it("409s when the review was already decided", async () => {
    const job = await pendingReview(undefined, { resolvedAt: new Date() });
    const res = await decide(job.id, { action: "APPROVE" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This review was already decided");
  });

  it("410s when the review window has expired", async () => {
    const job = await pendingReview(undefined, { expiresAt: new Date(Date.now() - 1000) });
    const res = await decide(job.id, { action: "APPROVE" });
    expect(res.status).toBe(410);
    expect(res.body.error).toBe("The review window has expired");
  });

  it("404s a job with no review", async () => {
    expect((await decide("nope", { action: "APPROVE" })).status).toBe(404);
  });

  it.each([{ action: "MAYBE" }, {}, { action: "REJECT", reason: "x".repeat(501) }])("validates the body %j", async (body) => {
    const job = await pendingReview();
    expect((await decide(job.id, body)).status).toBe(400);
  });
});
