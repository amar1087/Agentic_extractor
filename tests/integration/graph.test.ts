// tests/integration/graph.test.ts
// PURPOSE: The full LangGraph agent chain on Postgres checkpoints: happy path,
// retries, human review, unknown vendors, policies, duplicates and restarts.

// The agent chain end to end: PARSE → EXTRACT → VALIDATE → VERIFY → STORE, with
// retries, human review and every exit, against Postgres and a fake LLM.

import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeJob, runJob } from "../../src/agent/graph.js";
import type { AgentStateType, ReviewDecision } from "../../src/agent/state.js";
import { config } from "../../src/config.js";
import { createOrg, prisma, resetDb } from "../helpers/db.js";
import { FakeLLM, startFakeLLM } from "../helpers/fake-llm.js";
import { invoiceText, makeInvoice } from "../helpers/invoice.js";
import { makePdf } from "../helpers/pdf.js";

/** What hitlNode saves on the checkpoint row. */
type Snapshot = { extracted: unknown; errors: string[]; retryCount: number };

let llm: FakeLLM;
let orgId: string;

beforeAll(async () => {
  llm = await startFakeLLM();
  await fs.mkdir(config.storageDir, { recursive: true });
});
afterAll(() => llm.close());
beforeEach(async () => {
  await resetDb();
  llm.reset();
  config.llm.baseUrl = llm.url;
  orgId = (await createOrg()).id;
  await prisma.tenantConfig.create({ data: { orgId, reviewerEmails: [], supportedCurrencies: [], reminderRecipients: [] } });
  await prisma.vendorWhitelist.create({ data: { orgId, vendorName: "Acme Corporation", approvedBy: "seed" } });
});

const KINDS = {
  EMAIL_TEXT: { ext: "txt", mimeType: "text/plain" },
  EMAIL_PDF: { ext: "pdf", mimeType: "application/pdf" },
  EMAIL_IMAGE: { ext: "png", mimeType: "image/png" },
} as const;

async function newJob(content: string | Buffer, sourceType: keyof typeof KINDS = "EMAIL_TEXT") {
  const { ext, mimeType } = KINDS[sourceType];
  const filePath = path.join(config.storageDir, `${crypto.randomUUID()}.${ext}`);
  await fs.writeFile(filePath, content);
  return prisma.ingestionJob.create({
    data: { orgId, source: "UPLOAD", sourceType, filePath, mimeType, contentHash: crypto.randomUUID(), fileName: `t.${ext}` },
  });
}

const job = (id: string) => prisma.ingestionJob.findUniqueOrThrow({ where: { id } });
const checkpoint = (jobId: string) => prisma.checkpoint.findUniqueOrThrow({ where: { jobId } });
const ledger = () => prisma.extractedInvoice.findMany({ where: { orgId } });
const decision = (action: ReviewDecision["action"], extra: Partial<ReviewDecision> = {}): ReviewDecision => ({ action, decidedBy: "reviewer@example.test", ...extra });
async function timeline(jobId: string) {
  const events = await prisma.agentEvent.findMany({ where: { jobId, phase: "END" }, orderBy: { createdAt: "asc" } });
  return events.map((e) => `${e.node}:${e.outcome}`);
}

describe("happy path", () => {
  it("stores a valid invoice from a whitelisted vendor in integer cents", async () => {
    const inv = makeInvoice({ totals: { subtotal: 1250, tax: 125.55, grandTotal: 1375.55 } });
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);

    const { paused, state } = await runJob(j.id);

    expect(paused).toBe(false);
    expect(state.status).toBe("COMPLETED");
    expect(await job(j.id)).toMatchObject({ status: "COMPLETE", currentNode: null, retryCount: 1, invoiceId: state.invoiceId });
    const [row] = await ledger();
    expect(row).toMatchObject({
      invoiceRef: inv.invoiceMeta.invoiceId, vendorName: "Acme Corporation", vendorTaxId: "12-3456789",
      subtotalCents: 125000, taxCents: 12555, grandTotalCents: 137555, currency: "USD", status: "COMPLETE", paymentStatus: "UNPAID",
    });
    expect(row.dueDate?.toISOString().slice(0, 10)).toBe(inv.invoiceMeta.dueDate);
    expect(await timeline(j.id)).toEqual(["PARSE:PASS", "EXTRACT:PASS", "VALIDATE:PASS", "VERIFY:PASS", "STORE:PASS"]);
    expect(llm.requests).toHaveLength(1);
  });

  it("reads a PDF attachment's text layer and stores it", async () => {
    const inv = makeInvoice();
    const j = await newJob(makePdf(invoiceText(inv).split("\n")), "EMAIL_PDF");
    llm.reply(inv);
    const { state } = await runJob(j.id);
    expect(state.status).toBe("COMPLETED");
    expect(llm.prompt(0)).toContain(inv.invoiceMeta.invoiceId);
    expect(await timeline(j.id)).toEqual(["PARSE:PASS", "EXTRACT:PASS", "VALIDATE:PASS", "VERIFY:PASS", "STORE:PASS"]);
  });

  it("sends an image attachment to the vision model and stores it", async () => {
    const inv = makeInvoice();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const j = await newJob(png, "EMAIL_IMAGE");
    llm.reply(inv);
    const { state } = await runJob(j.id);
    expect(state.status).toBe("COMPLETED");
    expect(llm.requests[0].body.model).toBe(config.llm.visionModel);
    expect(llm.requests[0].body.messages?.[1]?.images).toEqual([png.toString("base64")]);
    expect((await ledger())[0]).toMatchObject({ sourceType: "EMAIL_IMAGE", invoiceRef: inv.invoiceMeta.invoiceId });
  });

  it("stores the vendor under the whitelist's spelling", async () => {
    const inv = makeInvoice({ vendor: { name: "ACME CORPORATION" } });
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(j.id);
    expect((await ledger())[0].vendorName).toBe("Acme Corporation");
  });

  it("works with a reasoning model that answers in the thinking channel", async () => {
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    llm.reply("", `<think>Reading the totals...</think>${JSON.stringify(inv)}`);
    expect((await runJob(j.id)).state.status).toBe("COMPLETED");
  });

  it("works with a reasoning model that writes a draft inside <think> first", async () => {
    const draft = makeInvoice({ totals: { grandTotal: 1 } });
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    llm.reply(`<think>${JSON.stringify(draft)} hmm, recheck</think>\n${JSON.stringify(inv)}`);
    await runJob(j.id);
    expect((await ledger())[0].grandTotalCents).toBe(137500);
  });
});

describe("retries", () => {
  it("re-extracts with the validation errors and succeeds on attempt 2", async () => {
    const good = makeInvoice();
    const wrong = { ...good, totals: { ...good.totals, grandTotal: 1400 } };
    const j = await newJob(invoiceText(good));
    llm.reply(wrong);
    llm.reply(good);

    const { state } = await runJob(j.id);

    expect(state.status).toBe("COMPLETED");
    expect(state.retryCount).toBe(2);
    expect(llm.prompt(1)).toContain("This is extraction attempt 2");
    expect(llm.prompt(1)).toContain("grand total is 1400.00");
    expect(await timeline(j.id)).toEqual(["PARSE:PASS", "EXTRACT:PASS", "VALIDATE:FAIL", "EXTRACT:PASS", "VALIDATE:PASS", "VERIFY:PASS", "STORE:PASS"]);
  });

  it("retries schema failures too", async () => {
    const good = makeInvoice();
    const j = await newJob(invoiceText(good));
    llm.reply({ ...good, items: [] });
    llm.reply(good);
    expect((await runJob(j.id)).state.status).toBe("COMPLETED");
    expect(llm.prompt(1)).toContain('Field "items"');
  });

  it("escalates to a human after 3 attempts (maxRetries = 2)", async () => {
    const bad = makeInvoice({ totals: { grandTotal: 9999 } });
    const j = await newJob(invoiceText(bad));
    llm.setDefault(() => ({ body: { message: { content: JSON.stringify(bad) } } }));

    const { paused } = await runJob(j.id);

    expect(paused).toBe(true);
    expect(llm.requests).toHaveLength(3);
    expect(llm.prompt(2)).toMatch(/^Extract ONLY/);
    expect(await job(j.id)).toMatchObject({ status: "AWAITING_REVIEW", currentNode: "HUMAN_REVIEW" });
    const cp = await checkpoint(j.id);
    expect(cp).toMatchObject({ reason: "VALIDATION_EXHAUSTED", nodeAt: "HUMAN_REVIEW", resolvedAt: null });
    expect((cp.snapshot as Snapshot).errors[0]).toMatch(/^Rule 2/);
    expect((cp.snapshot as Snapshot).retryCount).toBe(3);
    expect((await timeline(j.id)).at(-1)).toBe("HUMAN_REVIEW:WAITING");
  });

  it("honours the org's maxRetries (0 → a single attempt)", async () => {
    await prisma.tenantConfig.update({ where: { orgId }, data: { maxRetries: 0 } });
    const bad = makeInvoice({ totals: { grandTotal: 9999 } });
    const j = await newJob(invoiceText(bad));
    llm.setDefault(() => ({ body: { message: { content: JSON.stringify(bad) } } }));
    expect((await runJob(j.id)).paused).toBe(true);
    expect(llm.requests).toHaveLength(1);
  });

  it("falls through to review, not a crash, when the LLM is unreachable", async () => {
    config.llm.baseUrl = "http://127.0.0.1:9";
    const j = await newJob(invoiceText(makeInvoice()));
    const { paused, state } = await runJob(j.id);
    expect(paused).toBe(true);
    expect(state.errors[0]).toMatch(/^EXTRACT error:/);
    expect(await checkpoint(j.id)).toMatchObject({ reason: "VALIDATION_EXHAUSTED" });
    expect(((await checkpoint(j.id)).snapshot as Snapshot).extracted).toBeNull();
  });
});

describe("human review decisions", () => {
  async function exhausted() {
    const bad = makeInvoice({ totals: { grandTotal: 9999 } });
    const j = await newJob(invoiceText(bad));
    llm.setDefault(() => ({ body: { message: { content: JSON.stringify(bad) } } }));
    await runJob(j.id);
    llm.setDefault(null);
    return { j, bad };
  }

  it("APPROVE with corrections re-verifies, then stores the corrected values", async () => {
    const { j, bad } = await exhausted();
    const corrected = { ...bad, totals: { ...bad.totals, grandTotal: 1375 } };
    const { paused, state } = await resumeJob(j.id, decision("APPROVE", { corrected }));
    expect(paused).toBe(false);
    expect(state.status).toBe("COMPLETED");
    expect((await ledger())[0].grandTotalCents).toBe(137500);
    expect((await ledger())[0].errorLog).toEqual({ approvedBy: "reviewer@example.test", action: "APPROVE" });
    expect(await checkpoint(j.id)).toMatchObject({ decision: "APPROVE", decidedBy: "reviewer@example.test" });
    expect((await checkpoint(j.id)).resolvedAt).not.toBeNull();
    expect((await timeline(j.id)).slice(-3)).toEqual(["HUMAN_REVIEW:APPROVE", "VERIFY:PASS", "STORE:PASS"]);
    expect(await job(j.id)).toMatchObject({ status: "COMPLETE" });
  });

  it("APPROVE of a bad-maths invoice still catches a duplicate in VERIFY", async () => {
    const { j, bad } = await exhausted();
    await prisma.extractedInvoice.create({
      data: { orgId, s3Key: "x", sourceType: "API", vendorName: "Acme Corporation", invoiceRef: bad.invoiceMeta.invoiceId, issueDate: new Date(), subtotalCents: 1, taxCents: 0, grandTotalCents: 1, lineItemsJson: [], status: "COMPLETE" },
    });
    const { state } = await resumeJob(j.id, decision("APPROVE"));
    expect(state.status).toBe("DUPLICATE");
    expect(await job(j.id)).toMatchObject({ status: "DUPLICATE" });
    // caught by VERIFY's check, not by STORE's unique key
    expect((await timeline(j.id)).slice(-3)).toEqual(["HUMAN_REVIEW:APPROVE", "VERIFY:SKIP", "REJECTED:SKIP"]);
  });

  it("REJECT ends the run without touching the ledger", async () => {
    const { j } = await exhausted();
    const { state } = await resumeJob(j.id, decision("REJECT", { reason: "Not our invoice" }));
    expect(state.status).toBe("REJECTED");
    expect(state.errors).toEqual(["Not our invoice"]);
    expect(await job(j.id)).toMatchObject({ status: "REJECTED" });
    expect(await ledger()).toHaveLength(0);
    expect((await timeline(j.id)).slice(-2)).toEqual(["HUMAN_REVIEW:REJECT", "REJECTED:REJECT"]);
  });

  it("rejecting an empty extraction explains why", async () => {
    config.llm.baseUrl = "http://127.0.0.1:9";
    const j = await newJob(invoiceText(makeInvoice()));
    await runJob(j.id);
    const { state } = await resumeJob(j.id, decision("APPROVE")); // nothing to approve → rejected
    expect(state.status).toBe("REJECTED");
    expect(state.errors).toEqual(["Rejected — nothing could be extracted"]);
  });
});

describe("unknown vendors", () => {
  const stranger = () => makeInvoice({ vendor: { name: "Initech Software" } });

  it("pause for review with reason UNKNOWN_VENDOR", async () => {
    const inv = stranger();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    expect((await runJob(j.id)).paused).toBe(true);
    expect(await checkpoint(j.id)).toMatchObject({ reason: "UNKNOWN_VENDOR" });
    expect((await timeline(j.id)).slice(-2)).toEqual(["VERIFY:ESCALATE", "HUMAN_REVIEW:WAITING"]);
  });

  it("APPROVE stores it once without whitelisting the vendor", async () => {
    const inv = stranger();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(j.id);
    expect((await resumeJob(j.id, decision("APPROVE"))).state.status).toBe("COMPLETED");
    expect((await timeline(j.id)).slice(-2)).toEqual(["HUMAN_REVIEW:APPROVE", "STORE:PASS"]);
    expect(await prisma.vendorWhitelist.count({ where: { orgId, vendorName: "Initech Software" } })).toBe(0);
  });

  it("APPROVE_AND_WHITELIST adds the vendor, re-verifies and stores", async () => {
    const inv = stranger();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(j.id);
    expect((await resumeJob(j.id, decision("APPROVE_AND_WHITELIST"))).state.status).toBe("COMPLETED");
    expect(await prisma.vendorWhitelist.findFirst({ where: { orgId, vendorName: "Initech Software" } })).toMatchObject({ approvedBy: "reviewer@example.test", taxId: "12-3456789" });
    expect((await timeline(j.id)).slice(-3)).toEqual(["HUMAN_REVIEW:APPROVE", "VERIFY:PASS", "STORE:PASS"]);

    // the next invoice from them goes straight through
    const next = stranger();
    const j2 = await newJob(invoiceText(next));
    llm.reply(next);
    expect((await runJob(j2.id)).paused).toBe(false);
  });

  it("go straight through when the org auto-verifies vendors", async () => {
    await prisma.tenantConfig.update({ where: { orgId }, data: { autoVerifyVendors: true } });
    const inv = stranger();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    expect((await runJob(j.id)).state.status).toBe("COMPLETED");
  });

  it("notify reviewers by webhook with a link to the review", async () => {
    const hook = await startFakeLLM();
    try {
      hook.setDefault(() => ({ body: { ok: true } }));
      await prisma.tenantConfig.update({ where: { orgId }, data: { reviewWebhookUrl: `${hook.url}/hook` } });
      const inv = stranger();
      const j = await newJob(invoiceText(inv));
      llm.reply(inv);
      await runJob(j.id);
      expect(hook.requests).toHaveLength(1);
      expect(hook.requests[0]).toMatchObject({ path: "/hook", body: { orgId, jobId: j.id, reason: "UNKNOWN_VENDOR", reviewUrl: `http://app.test/review/${j.id}` } });
      expect(hook.requests[0].body.message).toMatch(/unknown vendor requires approval/);
    } finally {
      await hook.close();
    }
  });

  it("still pause for review when the webhook is down", async () => {
    await prisma.tenantConfig.update({ where: { orgId }, data: { reviewWebhookUrl: "http://127.0.0.1:9/hook" } });
    const inv = stranger();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    expect((await runJob(j.id)).paused).toBe(true);
  });
});

describe("tenant policies", () => {
  it.each([
    ["requireDueDate", { requireDueDate: true }, makeInvoice({ invoiceMeta: { dueDate: null } }), "Invoice has no due date"],
    ["requireVendorTaxId", { requireVendorTaxId: true }, makeInvoice({ vendor: { taxId: null } }), 'Vendor "Acme Corporation" has no Tax ID'],
    ["supportedCurrencies", { supportedCurrencies: ["EUR"] }, makeInvoice(), "Currency USD is not in your supported currencies (EUR)"],
  ])("%s escalates as POLICY; approving stores without re-checking", async (_name, policy, inv, message) => {
    await prisma.tenantConfig.update({ where: { orgId }, data: policy });
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    expect((await runJob(j.id)).paused).toBe(true);
    const cp = await checkpoint(j.id);
    expect(cp.reason).toBe("POLICY");
    expect((cp.snapshot as Snapshot).errors[0]).toContain(message);
    expect((await resumeJob(j.id, decision("APPROVE"))).state.status).toBe("COMPLETED");
    expect((await timeline(j.id)).slice(-2)).toEqual(["HUMAN_REVIEW:APPROVE", "STORE:PASS"]);
  });
});

describe("duplicates and unreadable input", () => {
  it("skips an invoice number that's already in the ledger", async () => {
    const inv = makeInvoice();
    const first = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(first.id);

    const second = await newJob(`${invoiceText(inv)}\n(resent)`);
    llm.reply(inv);
    const { state } = await runJob(second.id);
    expect(state.status).toBe("DUPLICATE");
    expect(state.errors[0]).toMatch(/was already processed/);
    expect(await timeline(second.id)).toEqual(["PARSE:PASS", "EXTRACT:PASS", "VALIDATE:PASS", "VERIFY:SKIP", "REJECTED:SKIP"]);
    expect(await job(second.id)).toMatchObject({ status: "DUPLICATE" });
    expect(await ledger()).toHaveLength(1);
    expect((await timeline(second.id)).slice(-2)).toEqual(["VERIFY:SKIP", "REJECTED:SKIP"]);
  });

  it("allows the same invoice number in another org", async () => {
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(j.id);

    const otherOrg = await createOrg();
    await prisma.tenantConfig.create({ data: { orgId: otherOrg.id, autoVerifyVendors: true, reviewerEmails: [], supportedCurrencies: [], reminderRecipients: [] } });
    const filePath = path.join(config.storageDir, `${crypto.randomUUID()}.txt`);
    await fs.writeFile(filePath, invoiceText(inv));
    const j2 = await prisma.ingestionJob.create({ data: { orgId: otherOrg.id, source: "UPLOAD", sourceType: "EMAIL_TEXT", filePath, mimeType: "text/plain", contentHash: "x" } });
    llm.reply(inv);
    expect((await runJob(j2.id)).state.status).toBe("COMPLETED");
  });

  it("sends unreadable input straight to review without calling the model", async () => {
    const j = await newJob("hi");
    const { paused } = await runJob(j.id);
    expect(paused).toBe(true);
    expect(llm.requests).toHaveLength(0);
    expect((await timeline(j.id))).toEqual(["PARSE:FAIL", "HUMAN_REVIEW:WAITING"]);
  });
});

describe("restarts", () => {
  it("runJob on a job paused for review doesn't start it again", async () => {
    const inv = makeInvoice({ vendor: { name: "Initech Software" } });
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    await runJob(j.id);
    const { paused } = await runJob(j.id); // e.g. recoverJobs after a restart
    expect(paused).toBe(true);
    expect(llm.requests).toHaveLength(1);
  });
});

describe("database failures inside the graph", () => {
  it("a VERIFY error sends the invoice to human review instead of the ledger", async () => {
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    const spy = vi.spyOn(prisma.extractedInvoice, "findUnique").mockRejectedValueOnce(new Error("connection reset"));
    try {
      const { paused } = await runJob(j.id);
      expect(paused).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await timeline(j.id)).toEqual(["PARSE:PASS", "EXTRACT:PASS", "VALIDATE:PASS", "VERIFY:FAIL", "HUMAN_REVIEW:WAITING"]);
    expect(await job(j.id)).toMatchObject({ status: "AWAITING_REVIEW" });
    expect(await ledger()).toHaveLength(0);
  });

  it("a STORE error ends the run as STORE_FAILED with the reason recorded", async () => {
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    llm.reply(inv);
    const spy = vi.spyOn(prisma.extractedInvoice, "create").mockRejectedValueOnce(new Error("disk full"));
    try {
      const { state } = await runJob(j.id);
      expect(state.status).toBe("STORE_FAILED");
      expect(state.errors).toEqual(["STORE error: disk full"]);
    } finally {
      spy.mockRestore();
    }
    expect((await timeline(j.id)).at(-1)).toBe("STORE:FAIL");
    expect(await job(j.id)).toMatchObject({ status: "FAILED", currentNode: null });
    expect(await ledger()).toHaveLength(0);
  });
});

describe("STORE edge cases", () => {
  it("updates the job's existing ledger row when a crashed run is resumed", async () => {
    const { storeNode } = await import("../../src/agent/nodes/store.js");
    const inv = makeInvoice();
    const j = await newJob(invoiceText(inv));
    const base = { jobId: j.id, orgId, sourceType: "EMAIL_TEXT" as const, filePath: null, mimeType: null, text: "", retryCount: 1, maxRetries: 2, errors: [], status: "VENDOR_KNOWN", note: null, reviewReason: null, decision: null, invoiceId: null };
    const first = await storeNode({ ...base, extracted: inv });
    const again = await storeNode({ ...base, extracted: { ...inv, totals: { subtotal: 1300, tax: 100, grandTotal: 1400 } } });
    expect(again.invoiceId).toBe(first.invoiceId);
    expect(await ledger()).toHaveLength(1);
    expect((await ledger())[0]).toMatchObject({ subtotalCents: 130000, taxCents: 10000, grandTotalCents: 140000 });
  });

  it("reports a race with another job storing the same invoice as DUPLICATE", async () => {
    const { storeNode } = await import("../../src/agent/nodes/store.js");
    const inv = makeInvoice();
    const a = await newJob(invoiceText(inv));
    const b = await newJob(`${invoiceText(inv)} `);
    const base = { orgId, sourceType: "EMAIL_TEXT" as const, filePath: null, mimeType: null, text: "", retryCount: 1, maxRetries: 2, errors: [], status: "VENDOR_KNOWN", note: null, reviewReason: null, decision: null, invoiceId: null, extracted: inv };
    await storeNode({ ...base, jobId: a.id });
    const out = await storeNode({ ...base, jobId: b.id });
    expect(out).toMatchObject({ status: "DUPLICATE", note: "Duplicate (race) — already in the ledger" });
  });

  it("fails cleanly with nothing to store", async () => {
    const { storeNode } = await import("../../src/agent/nodes/store.js");
    expect(await storeNode({ extracted: null } as unknown as AgentStateType)).toEqual({ status: "STORE_FAILED", errors: ["No extracted invoice to store"] });
  });
});
