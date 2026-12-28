// tests/integration/gmail-mailer.test.ts
// PURPOSE: Gmail sync and OAuth, and the mailer fallbacks, with Google mocked.

// Gmail intake (sync), OAuth state handling and the outbound mailer's fallbacks.
// Google is never called: gmailForOrg is replaced by an in-memory mailbox.

import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config.js";
import { encrypt } from "../../src/auth/crypto.js";
import { getConsentUrl, gmailForOrg, orgIdFromState } from "../../src/ingestion/gmail/oauth.js";
import { syncAllMailboxes, syncGmail } from "../../src/ingestion/gmail/sync.js";
import { enqueueJob } from "../../src/queue/queue.js";
import { activeChannel, sendMail } from "../../src/reminders/mailer.js";
import { app } from "../../src/server/app.js";
import { createOrg, prisma, resetDb } from "../helpers/db.js";
import { makePdf } from "../helpers/pdf.js";

vi.mock("../../src/queue/queue.js", () => ({ enqueueJob: vi.fn(), enqueueResume: vi.fn(), queueDepth: () => ({ pending: 0, active: 0 }), recoverJobs: vi.fn() }));
vi.mock("../../src/ingestion/gmail/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ingestion/gmail/oauth.js")>()),
  gmailForOrg: vi.fn(),
}));
const smtpSend = vi.fn();
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail: smtpSend })) } }));

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

type Gmail = NonNullable<Awaited<ReturnType<typeof gmailForOrg>>>["gmail"];
type SendRequest = { userId: string; requestBody: { raw: string } };
type FakeMessage = { id: string; subject: string; from?: string; body?: string; attachments?: { filename: string; mimeType: string; data: Buffer }[] };

function fakeGmail(messages: FakeMessage[], opts: { failWith?: unknown } = {}) {
  const sent: SendRequest[] = [];
  const queries: string[] = [];
  const gmail = {
    users: {
      messages: {
        list: vi.fn(async ({ q }: { q: string }) => {
          queries.push(q);
          if (opts.failWith) throw opts.failWith;
          return { data: { messages: messages.map((m) => ({ id: m.id })) } };
        }),
        get: vi.fn(async ({ id }: { id: string }) => {
          const m = messages.find((x) => x.id === id)!;
          const parts: object[] = [];
          if (m.body) parts.push({ partId: "0", mimeType: "text/plain", body: { data: b64url(m.body) } });
          (m.attachments ?? []).forEach((a, i) => parts.push({ partId: String(i + 1), filename: a.filename, mimeType: a.mimeType, body: { attachmentId: `${m.id}-att-${i}` } }));
          return { data: { id: m.id, payload: { mimeType: "multipart/mixed", headers: [{ name: "Subject", value: m.subject }, { name: "From", value: m.from ?? "billing@vendor.test" }], parts } } };
        }),
        attachments: {
          get: vi.fn(async ({ messageId, id }: { messageId: string; id: string }) => {
            const m = messages.find((x) => x.id === messageId)!;
            const idx = Number(id.split("-att-")[1]);
            return { data: { data: b64url(m.attachments![idx].data) } };
          }),
        },
        send: vi.fn(async (req: SendRequest) => sent.push(req)),
      },
    },
  };
  return { gmail, sent, queries };
}

let orgId: string;
beforeEach(async () => {
  await resetDb();
  vi.mocked(enqueueJob).mockClear();
  vi.mocked(gmailForOrg).mockReset();
  smtpSend.mockReset();
  orgId = (await createOrg()).id;
  Object.assign(config.gmail, { clientId: "", clientSecret: "" });
  config.smtp.host = undefined;
});

async function connect(extra: Partial<{ status: string; canSend: boolean; lastSyncedAt: Date }> = {}) {
  return prisma.mailboxConnection.create({
    data: { orgId, provider: "gmail", emailAddress: "ap@org.test", refreshTokenEnc: await encrypt("refresh"), status: extra.status ?? "ACTIVE", canSend: extra.canSend ?? true, lastSyncedAt: extra.lastSyncedAt },
  });
}

describe("Gmail sync: why it can't run", () => {
  it("not_configured when Google credentials are missing", async () => {
    expect(await syncGmail(orgId)).toMatchObject({ connected: false, reason: "not_configured", message: expect.stringMatching(/GOOGLE_CLIENT_ID/) });
  });

  it("not_connected when no mailbox is connected", async () => {
    Object.assign(config.gmail, { clientId: "id", clientSecret: "secret" });
    expect(await syncGmail(orgId)).toMatchObject({ reason: "not_connected", message: expect.stringMatching(/Connect Gmail/) });
  });

  it("needs_reauth when access expired", async () => {
    Object.assign(config.gmail, { clientId: "id", clientSecret: "secret" });
    await connect({ status: "NEEDS_REAUTH" });
    expect(await syncGmail(orgId)).toMatchObject({ reason: "needs_reauth", message: expect.stringContaining("ap@org.test") });
  });
});

describe("Gmail sync: importing invoices", () => {
  beforeEach(() => {
    Object.assign(config.gmail, { clientId: "id", clientSecret: "secret" });
  });

  it("imports PDF and image attachments and invoice emails without attachments", async () => {
    const conn = await connect();
    const box = fakeGmail([
      { id: "m1", subject: "Invoice 1001", attachments: [{ filename: "inv.pdf", mimeType: "application/pdf", data: makePdf(["INVOICE 1001"]) }, { filename: "scan.png", mimeType: "image/png", data: Buffer.from("png-bytes") }] },
      { id: "m2", subject: "Your bill for June", from: "Acme <billing@acme.test>", body: "INVOICE in the email body, total 100.00" },
      { id: "m3", subject: "Lunch on Friday?", body: "Not an invoice" },
      { id: "m4", subject: "Invoice docs", attachments: [{ filename: "terms.zip", mimeType: "application/zip", data: Buffer.from("zip") }] },
    ]);
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });

    expect(await syncGmail(orgId)).toEqual({ imported: 3, skipped: 0, scanned: 4, connected: true });

    const jobs = await prisma.ingestionJob.findMany({ where: { orgId }, orderBy: { externalId: "asc" } });
    expect(jobs.map((j) => [j.source, j.sourceType, j.externalId, j.fileName])).toEqual([
      ["GMAIL", "EMAIL_PDF", "m1:1", "inv.pdf"],
      ["GMAIL", "EMAIL_IMAGE", "m1:2", "scan.png"],
      ["GMAIL", "EMAIL_TEXT", "m2", "Your bill for June.txt"],
    ]);
    expect(jobs[2]).toMatchObject({ emailFrom: "Acme <billing@acme.test>", emailSubject: "Your bill for June" });
    expect(enqueueJob).toHaveBeenCalledTimes(3);
    expect((await prisma.mailboxConnection.findUniqueOrThrow({ where: { orgId } })).lastSyncedAt).not.toBeNull();
  });

  it("re-syncing the same messages skips them (content-hash idempotency)", async () => {
    const conn = await connect();
    const box = fakeGmail([{ id: "m1", subject: "Invoice 7", body: "INVOICE seven, total 70.00" }]);
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });
    await syncGmail(orgId);
    expect(await syncGmail(orgId)).toMatchObject({ imported: 0, skipped: 1 });
  });

  it("searches from the last sync minus an hour, or 30 days back on first sync", async () => {
    const last = new Date("2026-06-01T12:00:00Z");
    const conn = await connect({ lastSyncedAt: last });
    const box = fakeGmail([]);
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });
    await syncGmail(orgId);
    expect(box.queries[0]).toContain(`after:${last.getTime() / 1000 - 3600}`);
    expect(box.queries[0]).toMatch(/subject:\(invoice OR bill/);
  });

  it("marks the mailbox for re-auth when Google says the token is revoked", async () => {
    const conn = await connect();
    const box = fakeGmail([], { failWith: Object.assign(new Error("invalid_grant"), { code: 400 }) });
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });
    expect(await syncGmail(orgId)).toMatchObject({ connected: false, reason: "needs_reauth" });
    expect((await prisma.mailboxConnection.findUniqueOrThrow({ where: { orgId } })).status).toBe("NEEDS_REAUTH");
  });

  it("rethrows other Gmail errors", async () => {
    const conn = await connect();
    const box = fakeGmail([], { failWith: Object.assign(new Error("quota exceeded"), { code: 429 }) });
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });
    await expect(syncGmail(orgId)).rejects.toThrow("quota exceeded");
  });

  it("the scheduler syncs every active mailbox and keeps going after a failure", async () => {
    const conn = await connect();
    const other = await createOrg();
    await prisma.mailboxConnection.create({ data: { orgId: other.id, provider: "gmail", emailAddress: "x@o.test", refreshTokenEnc: "x" } });
    const good = fakeGmail([{ id: "g1", subject: "Invoice 9", body: "INVOICE nine, total 9.00" }]);
    vi.mocked(gmailForOrg).mockImplementation(async (id) => {
      if (id === other.id) throw new Error("boom");
      return { gmail: good.gmail as unknown as Gmail, conn };
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await syncAllMailboxes();
    expect(await prisma.ingestionJob.count({ where: { orgId } })).toBe(1);
  });
});

describe("Gmail OAuth", () => {
  it("signs the org into a short-lived state token and reads it back", () => {
    Object.assign(config.gmail, { clientId: "id", clientSecret: "secret" });
    const url = new URL(getConsentUrl(orgId));
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("scope")).toContain("gmail.send");
    expect(orgIdFromState(url.searchParams.get("state")!)).toBe(orgId);
  });

  it("rejects a state token signed for another purpose or with another key", () => {
    expect(() => orgIdFromState(jwt.sign({ orgId, purpose: "login" }, process.env.JWT_SECRET!))).toThrow("Invalid OAuth state");
    expect(() => orgIdFromState(jwt.sign({ orgId, purpose: "gmail-oauth" }, "other-key"))).toThrow();
  });

  it("the callback redirects to Settings with an error for a bad state", async () => {
    const res = await request(app).get("/mailbox/oauth/google/callback?state=forged&code=x");
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^http:\/\/app\.test\/settings\?gmail=error&message=/);
  });
});

describe("mailer fallbacks", () => {
  const mail = { to: ["ap@org.test"], subject: "Due today: ünïcode", body: "Please pay." };

  it("PREVIEW (nothing sent) without Gmail or SMTP", async () => {
    vi.mocked(gmailForOrg).mockResolvedValue(null);
    expect(await activeChannel(orgId)).toBe("PREVIEW");
    expect(await sendMail(orgId, mail)).toEqual({ channel: "PREVIEW", status: "DRAFTED" });
  });

  it("SMTP when configured", async () => {
    vi.mocked(gmailForOrg).mockResolvedValue(null);
    Object.assign(config.smtp, { host: "smtp.test", port: 465, user: "u", pass: "p", from: "ap@sender.test" });
    expect(await sendMail(orgId, mail)).toEqual({ channel: "SMTP", status: "SENT" });
    expect(smtpSend).toHaveBeenCalledWith({ from: "ap@sender.test", to: ["ap@org.test"], subject: mail.subject, text: mail.body });
  });

  it("Gmail first when the connected mailbox granted gmail.send, with a UTF-8 subject", async () => {
    const conn = await connect({ canSend: true });
    const box = fakeGmail([]);
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: box.gmail as unknown as Gmail, conn });
    config.smtp.host = "smtp.test";
    expect(await sendMail(orgId, mail)).toEqual({ channel: "GMAIL", status: "SENT" });
    const raw = Buffer.from(box.sent[0].requestBody.raw, "base64url").toString();
    expect(raw).toContain("From: ap@org.test");
    expect(raw).toContain("To: ap@org.test");
    expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from(mail.subject).toString("base64")}?=`);
  });

  it("skips a read-only Gmail connection", async () => {
    const conn = await connect({ canSend: false });
    vi.mocked(gmailForOrg).mockResolvedValue({ gmail: fakeGmail([]).gmail as unknown as Gmail, conn });
    expect(await activeChannel(orgId)).toBe("PREVIEW");
  });

  it("records a FAILED reminder when sending fails", async () => {
    const { runReminderAgent } = await import("../../src/reminders/agent.js");
    vi.mocked(gmailForOrg).mockResolvedValue(null);
    config.smtp.host = "smtp.test";
    smtpSend.mockRejectedValue(new Error("connection refused"));
    config.llm.baseUrl = "http://127.0.0.1:9";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await prisma.extractedInvoice.create({
      data: { orgId, s3Key: "x", sourceType: "API", vendorName: "V", invoiceRef: "R-1", issueDate: new Date(), dueDate: new Date(), subtotalCents: 1, taxCents: 0, grandTotalCents: 1, lineItemsJson: [], status: "COMPLETE" },
    });
    expect(await runReminderAgent(orgId)).toEqual([expect.objectContaining({ status: "FAILED" })]);
    expect((await prisma.reminder.findFirstOrThrow({ where: { orgId } })).error).toBe("connection refused");
  });
});
