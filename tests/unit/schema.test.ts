// tests/unit/schema.test.ts
// PURPOSE: The Zod invoice schema (what the LLM reply must parse as) and the
// hand-written JSON Schema used for constrained decoding, kept in step.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { InvoiceJSONSchema, InvoiceSchema } from "../../src/validation/schema.js";
import { makeInvoice } from "../helpers/invoice.js";

const parse = (v: unknown) => InvoiceSchema.safeParse(v);

interface SchemaNode {
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  anyOf?: SchemaNode[];
  required?: string[];
  additionalProperties?: unknown;
}

/** Overwrite the value at a dotted path ("items.0.quantity") on a JSON clone. */
function setAt<T extends object>(target: T, path: string, value: unknown): T {
  const keys = path.split(".");
  let node = target as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) node = node[key] as Record<string, unknown>;
  node[keys[keys.length - 1]] = value;
  return target;
}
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

  // [label, path to overwrite (also the path Zod reports), bad value]
  it.each<[string, string, unknown]>([
    ["empty vendor name", "vendor.name", ""],
    ["empty invoice id", "invoiceMeta.invoiceId", ""],
    ["non-ISO issue date", "invoiceMeta.issueDate", "15/06/2026"],
    ["non-ISO due date", "invoiceMeta.dueDate", "June 30"],
    ["4-letter currency", "invoiceMeta.currency", "USDT"],
    ["no line items", "items", []],
    ["zero quantity", "items.0.quantity", 0],
    ["negative unit price", "items.0.unitPrice", -1],
    ["amount as a string", "totals.subtotal", "1,250.00"],
    ["zero grand total", "totals.grandTotal", 0],
    ["negative tax", "totals.tax", -5],
  ])("rejects %s", (_label, path, value) => {
    const inv = setAt(structuredClone(makeInvoice()), path, value);
    expect(issues(inv)).toContain(path);
  });
});

describe("InvoiceJSONSchema (constrained decoding)", () => {
  // Every object must list all its keys as required and forbid extras, so the model
  // can't silently drop a field; and no pattern/format keywords that grammar engines choke on.
  function walk(node: SchemaNode, path: string, visit: (n: SchemaNode, p: string) => void) {
    visit(node, path);
    if (node.type === "object") for (const [k, v] of Object.entries(node.properties ?? {})) walk(v, `${path}.${k}`, visit);
    if (node.type === "array" && node.items) walk(node.items, `${path}[]`, visit);
    for (const branch of node.anyOf ?? []) walk(branch, path, visit);
  }

  /** Every property path in a schema, e.g. "$.items[].quantity". */
  function propertyPaths(schema: SchemaNode) {
    const paths = new Set<string>();
    walk(schema, "$", (n, p) => {
      for (const k of Object.keys(n.properties ?? {})) paths.add(`${p}.${k}`);
    });
    return [...paths].sort();
  }

  it("requires every key and forbids additional properties on every object", () => {
    walk(InvoiceJSONSchema as SchemaNode, "$", (n, p) => {
      if (n.type !== "object") return;
      expect([...(n.required ?? [])].sort(), p).toEqual(Object.keys(n.properties ?? {}).sort());
      expect(n.additionalProperties, p).toBe(false);
    });
  });

  it("avoids pattern, format and anyOf", () => {
    const text = JSON.stringify(InvoiceJSONSchema);
    expect(text).not.toMatch(/"(pattern|format|anyOf|oneOf)"/);
  });

  it("covers exactly the Zod schema's fields, at every level", () => {
    const fromZod = z.toJSONSchema(InvoiceSchema, { io: "input" }) as SchemaNode;
    expect(propertyPaths(InvoiceJSONSchema as SchemaNode)).toEqual(propertyPaths(fromZod));
  });
});
