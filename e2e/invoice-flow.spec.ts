// e2e/invoice-flow.spec.ts
// PURPOSE: An invoice from paste to ledger in the browser, including human review.

// The core journey: invoices go through the agent chain, exceptions land in the
// review queue, a human decides, and approved invoices reach Payables.

import { expect, test } from "@playwright/test";
import { invoiceDoc, nav, pasteInvoice, signIn } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await signIn(page, "reviewer");
});

test("a clean invoice from an approved vendor goes straight to Payables", async ({ page }) => {
  const inv = invoiceDoc();
  await pasteInvoice(page, inv.text);
  await expect(page).toHaveURL(/\/runs\/.+/);
  await expect(page.getByText("Complete").first()).toBeVisible({ timeout: 20_000 });

  await nav(page, "Payables").click();
  const row = page.getByRole("row", { name: new RegExp(inv.id) });
  await expect(row).toContainText("Acme Corporation");
  await expect(row).toContainText("$1,375.00");
});

test("an unknown vendor waits for review; approve & whitelist stores it", async ({ page }) => {
  // A unique vendor per attempt: a retried attempt must not find it already whitelisted
  const vendor = `Initech Software ${Date.now().toString(36)}`;
  const inv = invoiceDoc({ vendor });
  await pasteInvoice(page, inv.text);
  await expect(page.getByText("Needs review").first()).toBeVisible({ timeout: 20_000 });

  await nav(page, /Review queue/).click();
  await page.getByRole("link", { name: new RegExp(vendor) }).click();
  await expect(page.getByText("Unknown vendor").first()).toBeVisible();
  await page.getByRole("button", { name: /Approve & whitelist/ }).click();
  await expect(page.getByText("Approved — the graph is resuming from its checkpoint")).toBeVisible();
  await expect(page.getByText("Complete").first()).toBeVisible({ timeout: 20_000 });

  await nav(page, "Vendors").click();
  await expect(page.getByRole("cell", { name: vendor, exact: true })).toBeVisible();
  await nav(page, "Payables").click();
  await expect(page.getByRole("row", { name: new RegExp(inv.id) })).toBeVisible();
});

test("an invoice whose maths never reconciles can be rejected with a reason", async ({ page }) => {
  const vendor = `Umbrella Supplies ${Date.now().toString(36)}`;
  const inv = invoiceDoc({ vendor, grandTotal: 9999 });
  await pasteInvoice(page, inv.text);
  await expect(page.getByText("Needs review").first()).toBeVisible({ timeout: 30_000 });

  await nav(page, /Review queue/).click();
  await page.getByRole("link", { name: new RegExp(vendor) }).click();
  await page.getByPlaceholder("e.g. Not our vendor, suspected phishing").fill("Totals don't add up");
  await page.getByRole("button", { name: "Reject" }).click();
  await expect(page.getByText("Rejected — the graph is closing this run")).toBeVisible();
  await expect(page.getByText("Rejected").first()).toBeVisible({ timeout: 20_000 });

  await nav(page, "Payables").click();
  await expect(page.getByRole("row", { name: new RegExp(inv.id) })).toHaveCount(0);
});

test("sending the same document twice opens the existing run", async ({ page }) => {
  const inv = invoiceDoc();
  await pasteInvoice(page, inv.text);
  await expect(page.getByText("Complete").first()).toBeVisible({ timeout: 20_000 });
  await pasteInvoice(page, inv.text);
  await expect(page.getByText("Already processed — opening the existing run")).toBeVisible();
});

test("an invoice can be marked paid from Payables", async ({ page }) => {
  const inv = invoiceDoc();
  await pasteInvoice(page, inv.text);
  await expect(page.getByText("Complete").first()).toBeVisible({ timeout: 20_000 });
  await nav(page, "Payables").click();
  await page.getByRole("row", { name: new RegExp(inv.id) }).click();
  await page.getByRole("button", { name: "Mark as paid" }).click();
  await expect(page.getByText("Marked as paid — reminders stop")).toBeVisible();
});
