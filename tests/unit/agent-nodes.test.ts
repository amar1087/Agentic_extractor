// tests/unit/agent-nodes.test.ts
// PURPOSE: Each agent node on its own (PARSE, EXTRACT, VALIDATE, REJECTED) plus the
// graph routing functions, with the fake LLM and no database.

import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { routeAfterParse, routeAfterValidate, routeAfterVerify } from "../../src/agent/graph.js";
import { extractNode } from "../../src/agent/nodes/extract.js";
import { parseNode } from "../../src/agent/nodes/parse.js";
import { rejectedNode } from "../../src/agent/nodes/rejected.js";
import { validateNode } from "../../src/agent/nodes/validate.js";
import type { AgentStateType } from "../../src/agent/state.js";
import { config } from "../../src/config.js";
import { FakeLLM, startFakeLLM } from "../helpers/fake-llm.js";
import { isoDay, makeInvoice } from "../helpers/invoice.js";
import { makePdf, makePdfPages } from "../helpers/pdf.js";

const state = (over: Partial<AgentStateType> = {}): AgentStateType => ({
  jobId: "job-1", orgId: "org-1", sourceType: "EMAIL_TEXT",
  filePath: null, mimeType: "text/plain", text: "",
  extracted: null, retryCount: 0, maxRetries: 2, errors: [],
  status: "STARTED", note: null, reviewReason: null, decision: null, invoiceId: null,
  ...over,
});

let tmp: string;
let llm: FakeLLM;
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ae-nodes-"));
  llm = await startFakeLLM();
});
afterAll(async () => {
  await llm.close();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  llm.reset();
  config.llm.baseUrl = llm.url;
});

// ── Routing ───────────────────────────────────────────────────────────────────

describe("graph routing", () => {
  it("PARSE → EXTRACT, or HUMAN_REVIEW when parsing failed", () => {
    expect(routeAfterParse(state({ status: "PARSED" }))).toBe("EXTRACT");
    expect(routeAfterParse(state({ status: "PARSE_FAILED" }))).toBe("HUMAN_REVIEW");
  });

  it.each([
    [0, 2, [], "VERIFY"],
    [1, 2, ["e"], "EXTRACT"], // after attempt 1
    [2, 2, ["e"], "EXTRACT"], // after attempt 2
    [3, 2, ["e"], "HUMAN_REVIEW"], // 3 attempts used: maxRetries=2 allows 3 in total
    [1, 0, ["e"], "HUMAN_REVIEW"], // retries disabled
  ])("VALIDATE with retryCount=%i maxRetries=%i errors=%j → %s", (retryCount, maxRetries, errors, next) => {
    expect(routeAfterValidate(state({ retryCount, maxRetries, errors: errors as string[] }))).toBe(next);
  });

  it.each([
    ["DUPLICATE", "REJECTED"],
    ["VENDOR_KNOWN", "STORE"],
    ["VENDOR_UNKNOWN", "HUMAN_REVIEW"],
    ["POLICY_FAILED", "HUMAN_REVIEW"],
    ["VERIFY_FAILED", "HUMAN_REVIEW"],
    ["VERIFY_SKIPPED", "HUMAN_REVIEW"],
  ])("VERIFY status %s → %s", (status, next) => {
    expect(routeAfterVerify(state({ status }))).toBe(next);
  });
});

// ── PARSE (Intake) ────────────────────────────────────────────────────────────

describe("PARSE node", () => {
  it("trims plain text (email body / API)", async () => {
    const out = await parseNode(state({ text: "   INVOICE #42 total 100   \n" }));
    expect(out).toMatchObject({ status: "PARSED", text: "INVOICE #42 total 100", errors: [] });
    expect(out.note).toBe("Read 21 characters of text");
  });

  it("fails text that is too short to be an invoice", async () => {
    const out = await parseNode(state({ text: "hi" }));
    expect(out).toMatchObject({ status: "PARSE_FAILED", errors: ["PARSE error: Parsed content is empty or too short to be a valid invoice"] });
  });

  it("reads the text layer of a PDF", async () => {
    const file = path.join(tmp, "inv.pdf");
    await fs.writeFile(file, makePdf(["INVOICE INV-PDF-1", "From: Acme Corporation", "Grand Total: 1375.00"]));
    const out = await parseNode(state({ sourceType: "EMAIL_PDF", filePath: file, mimeType: "application/pdf" }));
    expect(out.status).toBe("PARSED");
    expect(out.text).toContain("INV-PDF-1");
    expect(out.text).toContain("Grand Total: 1375.00");
    expect(out.note).toMatch(/characters of PDF$/);
  });

  it("keeps text from separate pages apart", async () => {
    const file = path.join(tmp, "two-pages.pdf");
    await fs.writeFile(file, makePdfPages([["Invoice Number: INV-77"], ["Grand Total: 1375.00"]]));
    const out = await parseNode(state({ sourceType: "EMAIL_PDF", filePath: file }));
    expect(out.text).toMatch(/INV-77\s*\n\s*Grand Total/);
  });

  it("explains that a scanned PDF (no text layer) isn't supported", async () => {
    const file = path.join(tmp, "scan.pdf");
    await fs.writeFile(file, makePdf([]));
    const out = await parseNode(state({ sourceType: "EMAIL_PDF", filePath: file }));
    expect(out.status).toBe("PARSE_FAILED");
    expect(out.errors![0]).toMatch(/no text layer \(scanned document\)/);
  });

  it("fails a PDF job without a stored file", async () => {
    const out = await parseNode(state({ sourceType: "EMAIL_PDF", filePath: null }));
    expect(out).toMatchObject({ status: "PARSE_FAILED", errors: ["PARSE error: EMAIL_PDF job has no stored file"] });
  });

  it("fails on a corrupt PDF instead of crashing", async () => {
    const file = path.join(tmp, "broken.pdf");
    await fs.writeFile(file, "this is not a pdf");
    expect((await parseNode(state({ sourceType: "EMAIL_PDF", filePath: file }))).status).toBe("PARSE_FAILED");
  });

  it("hands images straight to the vision model", async () => {
    const out = await parseNode(state({ sourceType: "EMAIL_IMAGE", filePath: "/x.png" }));
    expect(out).toMatchObject({ status: "PARSED", errors: [], note: "Image attachment — handing off to the vision model" });
  });

  it("fails an image job without a stored file", async () => {
    expect((await parseNode(state({ sourceType: "EMAIL_IMAGE", filePath: null }))).status).toBe("PARSE_FAILED");
  });
});

// ── EXTRACT (Extractor) ───────────────────────────────────────────────────────

describe("EXTRACT node", () => {
  const text = "INVOICE INV-1 from Acme Corporation, total 1375.00";

  it("returns a schema-valid extraction and counts the attempt", async () => {
    const inv = makeInvoice({ invoiceMeta: { invoiceId: "INV-1" } });
    llm.reply(inv);
    const out = await extractNode(state({ text }));
    expect(out).toMatchObject({ status: "EXTRACTED", retryCount: 1, errors: [], extracted: inv });
    expect(out.note).toBe("Attempt 1: Acme Corporation · INV-1 · 3 line item(s) · USD 1375");
    expect(llm.prompt(0)).toContain("Extract all invoice data");
    expect(llm.prompt(0)).toContain(text);
    expect(llm.requests[0].body.format).toBeTypeOf("object");
  });

  it("works with a reasoning model that answers in the thinking channel", async () => {
    llm.reply("", `<think>Let me read the totals.</think> ${JSON.stringify(makeInvoice())}`);
    expect((await extractNode(state({ text }))).status).toBe("EXTRACTED");
  });

  it("works with a reasoning model that prefixes <think> with draft JSON", async () => {
    const draft = JSON.stringify({ vendor: { name: "draft" } });
    const final = makeInvoice({ vendor: { name: "Final Vendor" } });
    llm.reply(`<think>first try ${draft}</think>${JSON.stringify(final)}`);
    const out = await extractNode(state({ text }));
    expect(out.extracted?.vendor.name).toBe("Final Vendor");
  });

  it("feeds validation errors back on attempt 2", async () => {
    llm.reply(makeInvoice());
    await extractNode(state({ text, retryCount: 1, errors: ["Rule 2 (totals.grandTotal): Subtotal + tax = 1375.00, but grand total is 1400.00"] }));
    const prompt = llm.prompt(0);
    expect(prompt).toContain("This is extraction attempt 2");
    expect(prompt).toContain("1. Rule 2 (totals.grandTotal)");
    expect(prompt).toContain(text);
  });

  it("uses the simplified prompt from attempt 3 on", async () => {
    llm.reply(makeInvoice());
    const out = await extractNode(state({ text, retryCount: 2, errors: ["x"] }));
    expect(out.retryCount).toBe(3);
    expect(llm.prompt(0)).toMatch(/^Extract ONLY: vendor name/);
  });

  it("reports schema problems as errors for the next attempt", async () => {
    const bad = makeInvoice();
    bad.items = [];
    bad.invoiceMeta.issueDate = "06/15/2026";
    llm.reply(bad);
    const out = await extractNode(state({ text }));
    expect(out.status).toBe("EXTRACT_SCHEMA_FAIL");
    expect(out.extracted).toBeNull();
    expect(out.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('Field "items"'),
      expect.stringContaining('Field "invoiceMeta.issueDate"'),
    ]));
    expect(out.note).toBe("Attempt 1: output did not match the schema (2 issue(s))");
  });

  it("turns an unreachable model into EXTRACT_FAILED instead of throwing", async () => {
    config.llm.baseUrl = "http://127.0.0.1:9";
    const out = await extractNode(state({ text }));
    expect(out).toMatchObject({ status: "EXTRACT_FAILED", retryCount: 1, extracted: null });
    expect(out.errors![0]).toMatch(/^EXTRACT error: /);
  });

  it("turns a non-JSON reply into EXTRACT_FAILED", async () => {
    llm.reply("Sorry, I can't help with that.");
    expect((await extractNode(state({ text }))).status).toBe("EXTRACT_FAILED");
  });

  it("sends images to the vision model as base64", async () => {
    const file = path.join(tmp, "inv.png");
    await fs.writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    llm.reply(makeInvoice());
    await extractNode(state({ sourceType: "EMAIL_IMAGE", filePath: file }));
    const body = llm.requests[0].body;
    expect(body.model).toBe(config.llm.visionModel);
    expect(body.messages?.[1]?.images).toEqual([Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")]);
    expect(llm.prompt(0)).toContain("(see attached image)");
  });
});

// ── VALIDATE (Auditor) and REJECTED ───────────────────────────────────────────

describe("VALIDATE node", () => {
  it("passes a consistent invoice", async () => {
    const out = await validateNode(state({ extracted: makeInvoice() }));
    expect(out).toEqual({ errors: [], status: "VALIDATED", note: "All 5 rules passed — totals reconcile to the cent" });
  });

  it("formats rule violations for the retry prompt", async () => {
    const out = await validateNode(state({ extracted: makeInvoice({ totals: { grandTotal: 1400 } }) }));
    expect(out.status).toBe("VALIDATION_FAILED");
    expect(out.errors).toEqual(["Rule 2 (totals.grandTotal): Subtotal + tax = 1375.00, but grand total is 1400.00"]);
    expect(out.note).toBe(out.errors![0]);
  });

  it("summarises several violations in the note", async () => {
    const out = await validateNode(state({ extracted: makeInvoice({ invoiceMeta: { issueDate: isoDay(3), currency: "ABC" } }) }));
    expect(out.note).toMatch(/^2 rule violations — Rule 4/);
  });

  it("skips (keeping extraction errors) when nothing was extracted", async () => {
    expect(await validateNode(state({ errors: ["EXTRACT error: boom"] }))).toMatchObject({ status: "VALIDATION_SKIPPED", errors: ["EXTRACT error: boom"] });
    expect(await validateNode(state())).toMatchObject({ errors: ["No extracted data to validate"] });
  });
});

describe("REJECTED node", () => {
  it("keeps DUPLICATE as the final status", async () => {
    expect(await rejectedNode(state({ status: "DUPLICATE", note: null }))).toEqual({ status: "DUPLICATE", note: "Duplicate — skipped" });
  });

  it.each(["AWAITING_REVIEW", "VALIDATION_FAILED", "REJECTED"])("turns %s into REJECTED and keeps the reviewer's note", async (status) => {
    expect(await rejectedNode(state({ status, note: "Rejected by a@b.c" }))).toEqual({ status: "REJECTED", note: "Rejected by a@b.c" });
  });

  it("falls back to a plain note when the reviewer gave none", async () => {
    expect(await rejectedNode(state({ status: "AWAITING_REVIEW", note: null }))).toEqual({ status: "REJECTED", note: "Rejected" });
  });
});
