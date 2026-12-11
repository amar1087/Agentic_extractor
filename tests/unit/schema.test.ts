import { describe, expect, it } from "vitest";
import { InvoiceJSONSchema, InvoiceSchema } from "../../src/validation/schema.js";
import { makeInvoice } from "../helpers/invoice.js";

const parse = (v: unknown) => InvoiceSchema.safeParse(v);
const issues = (v: unknown) => {
  const r = parse(v);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

describe("InvoiceSchema (contract for LLM output)", () => {
  it("accepts a full invoice", () => {
    expect(parse(makeInvoice()).success).toBe(true);
  });

  it("accepts null for optional fields (models emit null for absent values)", () => {
    const inv = makeInvoice();
    const r = parse({ ...inv, vendor: { name: "X", taxId: null, address: null, email: null }, invoiceMeta: { ...inv.invoiceMeta, dueDate: null } });
    expect(r.success).toBe(true);
  });

  it("turns an empty vendor email into null", () => {
    const inv = makeInvoice();
    const r = parse({ ...inv, vendor: { ...inv.vendor, email: "" } });
    expect(r.success && r.data.vendor.email).toBeNull();
  });

  it("rejects a malformed vendor email", () => {
    const inv = makeInvoice();
    expect(issues({ ...inv, vendor: { ...inv.vendor, email: "not-an-email" } })).toContain("vendor.email");
  });

  it("defaults the currency to USD when missing", () => {
    const inv = makeInvoice();
    const { currency, ...meta } = inv.invoiceMeta;
    const r = parse({ ...inv, invoiceMeta: meta });
    expect(r.success && r.data.invoiceMeta.currency).toBe("USD");
  });

  it.each([
    ["empty vendor name", (i: any) => (i.vendor.name = ""), "vendor.name"],
    ["empty invoice id", (i: any) => (i.invoiceMeta.invoiceId = ""), "invoiceMeta.invoiceId"],
    ["non-ISO issue date", (i: any) => (i.invoiceMeta.issueDate = "15/06/2026"), "invoiceMeta.issueDate"],
    ["non-ISO due date", (i: any) => (i.invoiceMeta.dueDate = "June 30"), "invoiceMeta.dueDate"],
    ["4-letter currency", (i: any) => (i.invoiceMeta.currency = "USDT"), "invoiceMeta.currency"],
    ["no line items", (i: any) => (i.items = []), "items"],
    ["zero quantity", (i: any) => (i.items[0].quantity = 0), "items.0.quantity"],
    ["negative unit price", (i: any) => (i.items[0].unitPrice = -1), "items.0.unitPrice"],
    ["amount as a string", (i: any) => (i.totals.subtotal = "1,250.00"), "totals.subtotal"],
    ["zero grand total", (i: any) => (i.totals.grandTotal = 0), "totals.grandTotal"],
    ["negative tax", (i: any) => (i.totals.tax = -5), "totals.tax"],
  ])("rejects %s", (_label, mutate, path) => {
    const inv: any = structuredClone(makeInvoice());
    mutate(inv);
    expect(issues(inv)).toContain(path);
  });
});

describe("InvoiceJSONSchema (constrained decoding)", () => {
  // Every object must list all its keys as required and forbid extras, so the model
  // can't silently drop a field; and no pattern/format keywords that grammar engines choke on.
  function walk(node: any, path: string, visit: (n: any, p: string) => void) {
    visit(node, path);
    if (node?.type === "object") for (const [k, v] of Object.entries(node.properties)) walk(v, `${path}.${k}`, visit);
    if (node?.type === "array") walk(node.items, `${path}[]`, visit);
  }

  it("requires every key and forbids additional properties on every object", () => {
    walk(InvoiceJSONSchema, "$", (n, p) => {
      if (n.type !== "object") return;
      expect(n.required.sort(), p).toEqual(Object.keys(n.properties).sort());
      expect(n.additionalProperties, p).toBe(false);
    });
  });

  it("avoids pattern, format and anyOf", () => {
    const text = JSON.stringify(InvoiceJSONSchema);
    expect(text).not.toMatch(/"(pattern|format|anyOf|oneOf)"/);
  });

  it("covers the same top-level fields as the Zod schema", () => {
    expect(Object.keys((InvoiceJSONSchema as any).properties).sort()).toEqual(Object.keys(InvoiceSchema.shape).sort());
  });
});
