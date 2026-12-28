// e2e/helpers.ts
// PURPOSE: Sign-in and invoice-document helpers shared by the specs.

import { expect, Page } from "@playwright/test";
import { RoleName, USERS } from "./env.js";

export async function signIn(page: Page, role: RoleName) {
  const u = USERS[role];
  await page.goto("/");
  await page.getByLabel("Email").fill(u.email);
  await page.getByLabel("Password").fill(u.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
let n = 0;

/** An invoice in the format e2e/fake-llm.ts reads. Totals reconcile unless overridden. */
export function invoiceDoc(opts: { vendor?: string; grandTotal?: number; dueIn?: number } = {}) {
  const id = `E2E-${Date.now()}-${++n}`;
  const text = [
    "INVOICE",
    `From: ${opts.vendor ?? "Acme Corporation"}`,
    "Tax ID: 12-3456789",
    `Invoice Number: ${id}`,
    `Issue Date: ${day(-2)}`,
    `Due Date: ${day(opts.dueIn ?? 20)}`,
    "Currency: USD",
    "Item: Consulting | 10 | 100 | 1000",
    "Item: Support plan | 1 | 250 | 250",
    "Subtotal: 1250",
    "Tax: 125",
    `Grand Total: ${opts.grandTotal ?? 1375}`,
  ].join("\n");
  return { id, text };
}

export async function pasteInvoice(page: Page, text: string) {
  await nav(page, "Agent runs").click();
  await page.getByRole("button", { name: "Paste" }).click();
  await page.getByPlaceholder("Paste an invoice or the body of an invoice email…").fill(text);
  await page.getByRole("button", { name: "Send to agents" }).click();
}

/** A link in the sidebar (pages also contain links with the same words). */
export const nav = (page: Page, name: string | RegExp) => page.getByRole("navigation").getByRole("link", { name });
