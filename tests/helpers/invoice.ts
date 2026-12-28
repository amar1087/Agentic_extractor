// tests/helpers/invoice.ts
// PURPOSE: Builders for invoices in the shape the LLM returns (Invoice schema),
// plus the matching plain-text document, so each test states only what differs.

import type { Invoice } from "../../src/validation/schema.js";

export const isoDay = (offsetDays = 0, from = new Date()) =>
  new Date(from.getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);

type DeepPartial<T> = { [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

let counter = 0;

/** A valid, internally consistent invoice from a whitelisted-by-default vendor. */
export function makeInvoice(overrides: DeepPartial<Invoice> = {}): Invoice {
  counter++;
  const base: Invoice = {
    vendor: { name: "Acme Corporation", taxId: "12-3456789", address: "123 Business Street, New York", email: "billing@acme.com" },
    invoiceMeta: { invoiceId: `INV-${Date.now()}-${counter}`, issueDate: isoDay(-5), dueDate: isoDay(25), currency: "USD" },
    items: [
      { description: "Web Development Services", quantity: 10, unitPrice: 100, total: 1000 },
      { description: "Hosting Setup", quantity: 1, unitPrice: 200, total: 200 },
      { description: "Domain Registration", quantity: 2, unitPrice: 25, total: 50 },
    ],
    totals: { subtotal: 1250, tax: 125, grandTotal: 1375 },
  };
  return {
    vendor: { ...base.vendor, ...overrides.vendor },
    invoiceMeta: { ...base.invoiceMeta, ...overrides.invoiceMeta },
    items: (overrides.items as Invoice["items"]) ?? base.items,
    totals: { ...base.totals, ...overrides.totals },
  } as Invoice;
}

/** Plain-text document for an invoice; only used as the "file" content the parser reads. */
export function invoiceText(inv: Invoice) {
  return [
    "INVOICE",
    `From: ${inv.vendor.name}`,
    `Invoice Number: ${inv.invoiceMeta.invoiceId}`,
    `Issue Date: ${inv.invoiceMeta.issueDate}`,
    `Due Date: ${inv.invoiceMeta.dueDate ?? "-"}`,
    ...inv.items.map((i) => `${i.description}  Qty ${i.quantity}  @ ${i.unitPrice}  = ${i.total}`),
    `Subtotal: ${inv.totals.subtotal}`,
    `Tax: ${inv.totals.tax}`,
    `Grand Total: ${inv.totals.grandTotal}`,
  ].join("\n");
}
