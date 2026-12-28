// tests/integration/ingest.test.ts
// PURPOSE: Document intake: uploads and pasted text, the shared ingestDocument
// entry point, and the sample invoices.

import fs from "fs/promises";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config.js";
import { ingestDocument } from "../../src/ingestion/ingest.js";
import { enqueueJob } from "../../src/queue/queue.js";
import { renderSample } from "../../src/server/routes.js";
import { app } from "../../src/server/app.js";
import { bearer, createOrgWithRoles, createUser, cookie, prisma, resetDb } from "../helpers/db.js";
import { makePdf } from "../helpers/pdf.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
let n = 0;
const unique = (label = "text") => `INVOICE ${label} #${++n} ${Date.now()} — Grand Total 100.00`;

beforeAll(async () => {
  await resetDb();
  ctx = await createOrgWithRoles();
});
beforeEach(() => {
  vi.mocked(enqueueJob).mockClear();
});

describe("POST /api/ingest", () => {
  it("accepts pasted text: stores it, creates a QUEUED job and enqueues it", async () => {
    const text = unique();
    const res = await request(app).post("/api/ingest").set(ctx.as.reviewer).send({ text, fileName: "pasted.txt" });
    expect(res.status).toBe(201);
    expect(res.body.duplicate).toBe(false);
    const job = await prisma.ingestionJob.findUniqueOrThrow({ where: { id: res.body.job.id } });
    expect(job).toMatchObject({ orgId: ctx.org.id, source: "UPLOAD", sourceType: "EMAIL_TEXT", mimeType: "text/plain", fileName: "pasted.txt", status: "QUEUED" });
    expect(job.filePath).toContain(config.storageDir);
    expect(await fs.readFile(job.filePath!, "utf-8")).toBe(text);
    expect(enqueueJob).toHaveBeenCalledWith(job.id);
  });

  it("is idempotent: the same content returns the existing job (200) and isn't queued twice", async () => {
    const text = unique();
    const first = await request(app).post("/api/ingest").set(ctx.as.admin).send({ text });
    const again = await request(app).post("/api/ingest").set(ctx.as.reviewer).send({ text });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, job: { id: first.body.job.id } });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it("treats the same content in another org as a new job", async () => {
    const other = await createOrgWithRoles("Other");
    const text = unique();
    const a = await request(app).post("/api/ingest").set(ctx.as.admin).send({ text });
    const b = await request(app).post("/api/ingest").set(other.as.admin).send({ text });
    expect(b.status).toBe(201);
    expect(b.body.job.id).not.toBe(a.body.job.id);
  });

  it("marks Bearer-token calls as API ingestion", async () => {
    const res = await request(app).post("/api/ingest").set(bearer(ctx.reviewer)).send({ text: unique() });
    expect(res.body.job).toMatchObject({ source: "API", sourceType: "API" });
  });

  it("rejects text shorter than 10 characters", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.admin).send({ text: "too short" });
    expect(res.status).toBe(400);
  });

  it("accepts a PDF upload", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.reviewer)
      .attach("file", makePdf([unique("pdf")]), { filename: "inv.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(201);
    expect(res.body.job).toMatchObject({ sourceType: "EMAIL_PDF", mimeType: "application/pdf", fileName: "inv.pdf" });
    expect(res.body.job.filePath).toMatch(/\.pdf$/);
  });

  it.each([["image/png", "png"], ["image/jpeg", "jpg"], ["image/jpg", "jpg"]])("accepts an image (%s) and normalises image/jpg", async (type, ext) => {
    const res = await request(app).post("/api/ingest").set(ctx.as.admin)
      .attach("file", Buffer.from(unique(type)), { filename: `inv.${ext}`, contentType: type });
    expect(res.status).toBe(201);
    expect(res.body.job.sourceType).toBe("EMAIL_IMAGE");
    expect(res.body.job.mimeType).toBe(type === "image/png" ? "image/png" : "image/jpeg");
  });

  it("rejects unsupported file types with 415", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.admin)
      .attach("file", Buffer.from("PK zip"), { filename: "inv.zip", contentType: "application/zip" });
    expect(res.status).toBe(415);
    expect(res.body.error).toMatch(/Unsupported file type application\/zip/);
  });

  it("rejects files over 15 MB", async () => {
    const res = await request(app).post("/api/ingest").set(ctx.as.admin)
      .attach("file", Buffer.alloc(15 * 1024 * 1024 + 1, 65), { filename: "big.txt", contentType: "text/plain" });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
    expect(await prisma.ingestionJob.count({ where: { fileName: "big.txt" } })).toBe(0);
  });

  it("limits uploads per user per hour (INGEST_LIMIT_PER_HOUR)", async () => {
    const limit = Number(process.env.INGEST_LIMIT_PER_HOUR ?? 30); // same default as the server
    const uploader = cookie(await createUser(ctx.org.id, "reviewer"));
    for (let i = 0; i < limit; i++) {
      expect((await request(app).post("/api/ingest").set(uploader).send({ text: unique("limit") })).status).toBe(201);
    }
    const blocked = await request(app).post("/api/ingest").set(uploader).send({ text: unique("limit") });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("Upload limit reached, please try again later");
    // another user still can
    expect((await request(app).post("/api/ingest").set(ctx.as.admin).send({ text: unique() })).status).toBe(201);
  });
});

describe("ingestDocument (Gmail and API entry point)", () => {
  it("records email metadata and external id", async () => {
    const { job } = await ingestDocument({
      orgId: ctx.org.id, source: "GMAIL", content: unique("gmail"), mimeType: "text/plain",
      fileName: "Invoice.txt", externalId: "msg-1", emailFrom: "billing@vendor.test", emailSubject: "Invoice 42",
    });
    expect(job).toMatchObject({ source: "GMAIL", externalId: "msg-1", emailFrom: "billing@vendor.test", emailSubject: "Invoice 42" });
  });

  it("returns the existing job if a concurrent insert wins the race", async () => {
    // Hold both lookups until each has run, so both callers miss and both insert
    const findUnique = prisma.ingestionJob.findUnique.bind(prisma.ingestionJob);
    let looked = 0;
    let release!: () => void;
    const bothLooked = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(prisma.ingestionJob, "findUnique").mockImplementation(((args: Parameters<typeof findUnique>[0]) =>
      findUnique(args).then(async (row) => {
        if (++looked === 2) release();
        await bothLooked;
        return row;
      })) as unknown as typeof findUnique);
    const text = unique("race");
    const [a, b] = await Promise.all([
      ingestDocument({ orgId: ctx.org.id, source: "UPLOAD", content: text }),
      ingestDocument({ orgId: ctx.org.id, source: "UPLOAD", content: text }),
    ]);
    spy.mockRestore();
    expect(looked).toBe(2);
    expect(a.job.id).toBe(b.job.id);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    expect(await prisma.ingestionJob.count({ where: { orgId: ctx.org.id, contentHash: a.job.contentHash } })).toBe(1);
  });
});

describe("sample invoices", () => {
  it("renderSample fills {{DATE:±n}} relative to today", () => {
    const now = new Date("2026-06-15T10:00:00Z");
    expect(renderSample("Issued {{DATE:-30}}, due {{DATE:+5}}", now)).toBe("Issued 2026-05-16, due 2026-06-20");
  });

  it("GET /api/samples lists every sample with dates filled in", async () => {
    const res = await request(app).get("/api/samples").set(ctx.as.viewer);
    expect(res.status).toBe(200);
    expect(res.body.map((s: { id: unknown }) => s.id)).toEqual(expect.arrayContaining(["1-northwind-cloud.txt", "4-umbrella-math-error.txt"]));
    for (const s of res.body) {
      expect(s.title).toBeTruthy();
      expect(s.preview).not.toContain("{{DATE");
    }
  });

  it("POST /api/samples/:id/ingest queues the sample (without its header lines)", async () => {
    const res = await request(app).post("/api/samples/2-globex-overdue.txt/ingest").set(ctx.as.reviewer);
    expect([200, 201]).toContain(res.status);
    expect(enqueueJob).toHaveBeenCalledWith(res.body.job.id);
    const text = await fs.readFile(res.body.job.filePath, "utf-8");
    expect(text).not.toMatch(/^#/);
    expect(text).not.toContain("{{DATE");
  });

  it("404s an unknown sample and can't escape the samples folder", async () => {
    expect((await request(app).post("/api/samples/nope.txt/ingest").set(ctx.as.admin)).status).toBe(404);
    const traversal = await request(app).post(`/api/samples/${encodeURIComponent("../package.json")}/ingest`).set(ctx.as.admin);
    expect(traversal.status).toBe(404);
  });
});
