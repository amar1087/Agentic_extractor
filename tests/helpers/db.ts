// tests/helpers/db.ts
// PURPOSE: Database helpers for integration tests: wipe every table (app and
// LangGraph checkpoints), create orgs and users, and mint session tokens.

import crypto from "crypto";
import fs from "fs/promises";
import { hashPassword, issueToken, Role } from "../../src/auth/session.js";
import { config } from "../../src/config.js";
import { prisma } from "../../src/db/client.js";
import { assertTestDatabase } from "./global-db.js";

export { prisma };

export const PASSWORD = "correct-horse-battery";
// scrypt is deliberately slow; hash the shared test password once
const PASSWORD_HASH = hashPassword(PASSWORD);

export async function resetDb() {
  assertTestDatabase(process.env.DATABASE_URL ?? "");
  const tables = await prisma.$queryRaw<{ schemaname: string; tablename: string }[]>`
    SELECT schemaname, tablename FROM pg_tables
    WHERE schemaname IN ('public', 'langgraph') AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const list = tables.map((t) => `${ident(t.schemaname)}.${ident(t.tablename)}`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
  // Files stored by earlier ingests belong to the rows just wiped
  if (/[\\/]storage-(test|e2e)$/.test(config.storageDir)) {
    await fs.rm(config.storageDir, { recursive: true, force: true });
    await fs.mkdir(config.storageDir, { recursive: true });
  }
}

export async function createOrg(name = "Test Org") {
  const id = `org-${crypto.randomUUID()}`;
  return prisma.organization.create({ data: { id, name, billingEmail: `ap@${id}.test`, plan: "pro" } });
}

export async function createUser(orgId: string, role: Role, overrides: { email?: string; name?: string } = {}) {
  const email = overrides.email ?? `${role}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  return prisma.user.create({
    data: { orgId, email, name: overrides.name ?? `Test ${role}`, role, passwordHash: PASSWORD_HASH },
  });
}

export function tokenFor(user: { id: string; orgId: string; role: string; email: string; name: string }) {
  return issueToken({ sub: user.id, orgId: user.orgId, role: user.role as Role, email: user.email, name: user.name });
}

export const bearer = (user: Parameters<typeof tokenFor>[0]) => ({ Authorization: `Bearer ${tokenFor(user)}` });
export const cookie = (user: Parameters<typeof tokenFor>[0]) => ({ Cookie: `ae_token=${tokenFor(user)}` });

/** An org with one user per role and their auth headers (browser cookie, like the UI). */
export async function createOrgWithRoles(name = "Test Org") {
  const org = await createOrg(name);
  const admin = await createUser(org.id, "admin");
  const reviewer = await createUser(org.id, "reviewer");
  const viewer = await createUser(org.id, "viewer");
  return {
    org, admin, reviewer, viewer,
    as: { admin: cookie(admin), reviewer: cookie(reviewer), viewer: cookie(viewer) } as Record<Role, Record<string, string>>,
  };
}

/** A COMPLETE ledger invoice, optionally linked to a job. */
export async function createLedgerInvoice(orgId: string, data: Partial<{
  invoiceRef: string; vendorName: string; dueDate: Date | null; grandTotalCents: number; currency: string; paymentStatus: string;
}> = {}) {
  return prisma.extractedInvoice.create({
    data: {
      orgId,
      s3Key: "inline/test",
      sourceType: "EMAIL_TEXT",
      vendorName: data.vendorName ?? "Acme Corporation",
      invoiceRef: data.invoiceRef ?? `INV-${crypto.randomUUID().slice(0, 8)}`,
      issueDate: new Date(),
      dueDate: data.dueDate === undefined ? new Date(Date.now() + 10 * 86_400_000) : data.dueDate,
      currency: data.currency ?? "USD",
      subtotalCents: 100_00,
      taxCents: 10_00,
      grandTotalCents: data.grandTotalCents ?? 110_00,
      lineItemsJson: [],
      status: "COMPLETE",
      paymentStatus: data.paymentStatus ?? "UNPAID",
    },
  });
}

// Rows made back to back can share a millisecond, and lists sort by createdAt;
// hand out strictly increasing times so "newest first" assertions are stable
let lastCreatedAt = 0;
function nextCreatedAt() {
  lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
  return new Date(lastCreatedAt);
}

export async function createJob(orgId: string, data: Partial<{ status: string; filePath: string; sourceType: string; mimeType: string }> = {}) {
  return prisma.ingestionJob.create({
    data: {
      orgId,
      source: "UPLOAD",
      sourceType: data.sourceType ?? "EMAIL_TEXT",
      mimeType: data.mimeType ?? "text/plain",
      filePath: data.filePath ?? null,
      contentHash: crypto.randomUUID(),
      fileName: "test.txt",
      status: data.status ?? "QUEUED",
      createdAt: nextCreatedAt(),
    },
  });
}

export async function createCheckpoint(orgId: string, jobId: string, data: Partial<{
  snapshot: unknown; resolvedAt: Date | null; expiresAt: Date; reason: string;
}> = {}) {
  return prisma.checkpoint.create({
    data: {
      jobId, orgId,
      snapshot: (data.snapshot ?? { extracted: null, errors: [] }) as any,
      nodeAt: "HUMAN_REVIEW",
      reason: data.reason ?? "UNKNOWN_VENDOR",
      expiresAt: data.expiresAt ?? new Date(Date.now() + 72 * 3_600_000),
      resolvedAt: data.resolvedAt ?? null,
      createdAt: nextCreatedAt(),
    },
  });
}
