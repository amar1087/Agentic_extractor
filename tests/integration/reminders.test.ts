// tests/integration/reminders.test.ts
// PURPOSE: The collections agent: choosing the reminder stage, drafting with
// the LLM, delivery, and Remind now.

import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config.js";
import { runReminderAgent, sendReminderNow } from "../../src/reminders/agent.js";
import { app } from "../../src/server/app.js";
import { createLedgerInvoice, createOrgWithRoles, prisma, resetDb } from "../helpers/db.js";
import { FakeLLM, startFakeLLM } from "../helpers/fake-llm.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));

const DAY = 86_400_000;
const NOW = new Date("2026-06-15T09:00:00Z");
const due = (offset: number) => new Date(Date.UTC(2026, 5, 15) + offset * DAY); // offset days after 15 June

let llm: FakeLLM;
let ctx: Awaited<ReturnType<typeof createOrgWithRoles>>;
const draft = { subject: "Reminder: invoice due", body: "Hi team,\n\nPlease pay invoice X.\n\n— Agentic Extractor" };

beforeAll(async () => {
  llm = await startFakeLLM();
});
afterAll(() => llm.close());
beforeEach(async () => {
  await resetDb();
  llm.reset();
  config.llm.baseUrl = llm.url;
  llm.setDefault(() => ({ body: { message: { content: JSON.stringify(draft) } } }));
  ctx = await createOrgWithRoles();
});

const reminders = () => prisma.reminder.findMany({ where: { orgId: ctx.org.id }, orderBy: { createdAt: "asc" } });

describe("collections agent: which stage goes out", () => {
  it.each([
    [-5, null], // not yet in any window
    [-3, -3], // heads-up
    [-1, -3],
    [0, 0], // due today
    [3, 0],
    [7, 7], // a week overdue
    [40, 7],
  ])("invoice %i days from due → stage %s", async (daysFromDue, stage) => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: due(-daysFromDue) });
    const sent = await runReminderAgent(ctx.org.id, NOW);
    expect(sent).toEqual(stage === null ? [] : [{ invoiceId: inv.id, offsetDays: stage, status: "DRAFTED" }]);
  });

  it("sends each stage once, and never an earlier stage after a later one", async () => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    expect(await runReminderAgent(ctx.org.id, NOW)).toHaveLength(1);
    expect(await runReminderAgent(ctx.org.id, NOW)).toHaveLength(0);
    // a week later the overdue stage goes out
    expect(await runReminderAgent(ctx.org.id, new Date(NOW.getTime() + 7 * DAY))).toEqual([{ invoiceId: inv.id, offsetDays: 7, status: "DRAFTED" }]);
    expect((await reminders()).map((r) => [r.offsetDays, r.kind])).toEqual([[0, "DUE_TODAY"], [7, "OVERDUE"]]);
  });

  it("skips paid invoices, invoices without a due date, and other orgs when scoped", async () => {
    await createLedgerInvoice(ctx.org.id, { dueDate: due(0), paymentStatus: "PAID" });
    await createLedgerInvoice(ctx.org.id, { dueDate: null });
    const other = await createOrgWithRoles("Other");
    await createLedgerInvoice(other.org.id, { dueDate: due(0) });
    expect(await runReminderAgent(ctx.org.id, NOW)).toEqual([]);
  });

  it("covers every org when run by the scheduler", async () => {
    const other = await createOrgWithRoles("Other");
    await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    await createLedgerInvoice(other.org.id, { dueDate: due(0) });
    expect(await runReminderAgent(undefined, NOW)).toHaveLength(2);
  });

  it("does nothing for an org that turned reminders off", async () => {
    await prisma.tenantConfig.create({ data: { orgId: ctx.org.id, remindersEnabled: false, reviewerEmails: [], supportedCurrencies: [], reminderRecipients: [] } });
    await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    expect(await runReminderAgent(ctx.org.id, NOW)).toEqual([]);
  });

  it("uses the org's own stages", async () => {
    await prisma.tenantConfig.create({ data: { orgId: ctx.org.id, reminderOffsetsDays: [14, -10], reviewerEmails: [], supportedCurrencies: [], reminderRecipients: [] } });
    await createLedgerInvoice(ctx.org.id, { dueDate: due(10) });
    expect((await runReminderAgent(ctx.org.id, NOW))[0].offsetDays).toBe(-10);
  });
});

describe("collections agent: drafting and delivery", () => {
  it("has the model draft the email with a tone that matches the stage", async () => {
    await createLedgerInvoice(ctx.org.id, { vendorName: "Globex Logistics", invoiceRef: "GLX-9", grandTotalCents: 123456, dueDate: due(-20) });
    await runReminderAgent(ctx.org.id, NOW);
    const [r] = await reminders();
    expect(r).toMatchObject({ subject: draft.subject, body: draft.body, channel: "PREVIEW", status: "DRAFTED", kind: "OVERDUE" });
    const prompt = llm.prompt(0);
    expect(prompt).toContain("GLX-9");
    expect(prompt).toContain("Globex Logistics");
    expect(prompt).toContain("$1,234.56");
    expect(prompt).toContain("20 days overdue");
    expect(prompt).toContain("urgent");
    expect(llm.requests[0].body.options?.temperature).toBe(0.4);
  });

  it("falls back to a template when the model is down", async () => {
    config.llm.baseUrl = "http://127.0.0.1:9";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await createLedgerInvoice(ctx.org.id, { vendorName: "Northwind", invoiceRef: "NW-1", grandTotalCents: 5000, dueDate: due(-9) });
    await runReminderAgent(ctx.org.id, NOW);
    const [r] = await reminders();
    expect(r.subject).toBe("OVERDUE: Northwind invoice NW-1 — $50.00");
    expect(r.body).toContain("is 9 days overdue (due 2026-06-06)");
  });

  it("falls back to a template when the model's draft is unusable", async () => {
    llm.setDefault(() => ({ body: { message: { content: '{"subject": "x", "body": "too short"}' } } }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await createLedgerInvoice(ctx.org.id, { invoiceRef: "TPL-1", dueDate: due(3) });
    await runReminderAgent(ctx.org.id, NOW);
    expect((await reminders())[0].subject).toMatch(/^Upcoming: .* TPL-1/);
  });

  it("sends to the org's billing email unless reminder recipients are set", async () => {
    await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    await runReminderAgent(ctx.org.id, NOW);
    expect((await reminders())[0].recipients).toEqual([ctx.org.billingEmail]);

    await prisma.tenantConfig.create({ data: { orgId: ctx.org.id, reminderRecipients: ["ap-team@org.test"], reviewerEmails: [], supportedCurrencies: [] } });
    await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    await runReminderAgent(ctx.org.id, NOW);
    expect((await reminders())[1].recipients).toEqual(["ap-team@org.test"]);
  });
});

describe("Remind now", () => {
  it("sends today's stage for an invoice", async () => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: due(-2) });
    const r = await sendReminderNow(ctx.org.id, inv.id, NOW);
    expect(r).toMatchObject({ offsetDays: 2, kind: "OVERDUE", status: "DRAFTED" });
  });

  it("refuses twice in one day, paid invoices and invoices without a due date", async () => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: due(0) });
    await sendReminderNow(ctx.org.id, inv.id, NOW);
    await expect(sendReminderNow(ctx.org.id, inv.id, NOW)).rejects.toMatchObject({ status: 409, message: "A reminder for this invoice already went out today" });

    const paid = await createLedgerInvoice(ctx.org.id, { paymentStatus: "PAID" });
    await expect(sendReminderNow(ctx.org.id, paid.id, NOW)).rejects.toMatchObject({ status: 400, message: "Invoice is already paid" });

    const noDue = await createLedgerInvoice(ctx.org.id, { dueDate: null });
    await expect(sendReminderNow(ctx.org.id, noDue.id, NOW)).rejects.toMatchObject({ status: 400, message: "Invoice has no due date" });
  });

  it("works through the API and reports errors with the right status", async () => {
    const inv = await createLedgerInvoice(ctx.org.id, { dueDate: new Date() });
    expect((await request(app).post(`/api/invoices/${inv.id}/remind`).set(ctx.as.reviewer)).status).toBe(200);
    const again = await request(app).post(`/api/invoices/${inv.id}/remind`).set(ctx.as.reviewer);
    expect(again.status).toBe(409);
    expect((await request(app).post("/api/invoices/missing/remind").set(ctx.as.reviewer)).status).toBe(404);
  });

  it("POST /api/reminders/run runs the agent for the caller's org only", async () => {
    const mine = await createLedgerInvoice(ctx.org.id, { dueDate: new Date() });
    const other = await createOrgWithRoles("Other Org");
    const theirs = await createLedgerInvoice(other.org.id, { dueDate: new Date() });
    const res = await request(app).post("/api/reminders/run").set(ctx.as.reviewer);
    expect(res.body.sent.map((r: { invoiceId: string }) => r.invoiceId)).toEqual([mine.id]);
    expect(await prisma.reminder.count({ where: { invoiceId: theirs.id } })).toBe(0);
  });
});
