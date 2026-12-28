// e2e/roles.spec.ts
// PURPOSE: What each role sees and can do in the dashboard.

import { expect, test } from "@playwright/test";
import { USERS } from "./env.js";
import { invoiceDoc, nav, pasteInvoice, signIn } from "./helpers.js";

test("admins see the Users screen with every account", async ({ page }) => {
  await signIn(page, "admin");
  await nav(page, "Users").click();
  await expect(page.getByRole("heading", { name: "Users" })).toBeVisible();
  for (const u of Object.values(USERS)) await expect(page.getByText(u.email, { exact: true })).toBeVisible();
});

test("reviewers (testers) don't get the Users screen or see admin accounts", async ({ page }) => {
  await signIn(page, "reviewer");
  await expect(nav(page, "Users")).toHaveCount(0);
  await page.goto("/users");
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByText(USERS.admin.email, { exact: true })).toHaveCount(0);
});

test("reviewers can upload invoices", async ({ page }) => {
  await signIn(page, "reviewer");
  await pasteInvoice(page, invoiceDoc().text);
  await expect(page.getByText("Queued — the Intake agent has it")).toBeVisible();
});

test("viewers are told why they can't upload", async ({ page }) => {
  await signIn(page, "viewer");
  await pasteInvoice(page, invoiceDoc().text);
  await expect(page.getByText(/Your account is a viewer; this needs admin or reviewer/)).toBeVisible();
});
