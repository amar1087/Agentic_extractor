// tests/unit/validation-engine.test.ts
// PURPOSE: The six business rules in validateInvoice, one block per rule, plus how
// errors are reported when several fail at once.

import { describe, expect, it } from "vitest";
import { ISO_4217, validateInvoice } from "../../src/validation/engine.js";
import { isoDay, makeInvoice } from "../helpers/invoice.js";

const NOW = new Date("2026-06-15T12:00:00Z");
const rules = (errs: { rule: number }[]) => errs.map((e) => e.rule);

describe("validation engine (5 financial rules)", () => {
  it("accepts a consistent invoice", () => {
    expect(validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-10" } }), NOW)).toEqual([]);
  });

  describe("rule 1: line items sum to subtotal", () => {
    it("flags a subtotal that doesn't match the line items", () => {
      const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-10" }, totals: { subtotal: 1200, tax: 120, grandTotal: 1320 } }), NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 1, field: "totals.subtotal" })]);
      expect(errs[0].message).toContain("1250.00");
      expect(errs[0].message).toContain("1200.00");
    });

    it("flags a line whose total isn't quantity × unit price, naming the line", () => {
      const inv = makeInvoice({
        invoiceMeta: { issueDate: "2026-06-10" },
        items: [
          { description: "Widgets", quantity: 3, unitPrice: 10, total: 30 },
          { description: "Gadgets", quantity: 2, unitPrice: 15, total: 35 },
        ],
        totals: { subtotal: 65, tax: 0, grandTotal: 65 },
      });
      const errs = validateInvoice(inv, NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 1, field: "items.1.total" })]);
      expect(errs[0].message).toContain('Item 2 ("Gadgets")');
    });

    it("compares at 2 decimal places, so fractional unit prices that round to the cent pass", () => {
      const inv = makeInvoice({
        invoiceMeta: { issueDate: "2026-06-10" },
        items: [{ description: "Hours", quantity: 3, unitPrice: 33.333, total: 99.999 }],
        totals: { subtotal: 100, tax: 0, grandTotal: 100 },
      });
      expect(validateInvoice(inv, NOW)).toEqual([]);
    });

    it("uses exact decimal maths (0.1 + 0.2 = 0.3)", () => {
      const inv = makeInvoice({
        invoiceMeta: { issueDate: "2026-06-10" },
        items: [
          { description: "A", quantity: 1, unitPrice: 0.1, total: 0.1 },
          { description: "B", quantity: 1, unitPrice: 0.2, total: 0.2 },
        ],
        totals: { subtotal: 0.3, tax: 0, grandTotal: 0.3 },
      });
      expect(validateInvoice(inv, NOW)).toEqual([]);
    });
  });

  it("rule 2: flags subtotal + tax ≠ grand total", () => {
    const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-10" }, totals: { grandTotal: 1400 } }), NOW);
    expect(errs).toEqual([expect.objectContaining({ rule: 2, field: "totals.grandTotal" })]);
    expect(errs[0].message).toContain("1375.00");
  });

  describe("rule 4: issue date", () => {
    it("accepts today (end of day, UTC)", () => {
      expect(validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-15" } }), NOW)).toEqual([]);
    });

    it("rejects a future date", () => {
      const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-16" } }), NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 4, message: expect.stringContaining("future") })]);
    });

    it("rejects a date older than 2 years", () => {
      const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2024-06-14" } }), NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 4, message: expect.stringContaining("older than 2 years") })]);
    });

    it("accepts a date just inside the 2-year window", () => {
      expect(validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2024-06-16" } }), NOW)).toEqual([]);
    });

    it.each(["2026-13-01", "2026-02-30", "2026-04-31"])("rejects the impossible date %s", (issueDate) => {
      const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate } }), NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 4, message: expect.stringContaining("not a real date") })]);
    });

    it("uses the current time when `now` isn't given", () => {
      expect(validateInvoice(makeInvoice({ invoiceMeta: { issueDate: isoDay(1) } }))).toHaveLength(1);
    });
  });

  describe("rule 5: currency", () => {
    it.each(ISO_4217)("accepts %s", (currency) => {
      expect(validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-10", currency } }), NOW)).toEqual([]);
    });

    it("rejects an unsupported code", () => {
      const errs = validateInvoice(makeInvoice({ invoiceMeta: { issueDate: "2026-06-10", currency: "XYZ" } }), NOW);
      expect(errs).toEqual([expect.objectContaining({ rule: 5, field: "invoiceMeta.currency" })]);
    });
  });

  it("reports every broken rule at once", () => {
    const inv = makeInvoice({
      invoiceMeta: { issueDate: "2030-01-01", currency: "ABC" },
      items: [{ description: "X", quantity: 2, unitPrice: 10, total: 25 }],
      totals: { subtotal: 30, tax: 1, grandTotal: 99 },
    });
    expect(rules(validateInvoice(inv, NOW))).toEqual([1, 1, 2, 4, 5]);
  });
});
