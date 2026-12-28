// tests/unit/money.test.ts
// PURPOSE: Cents conversion and money formatting, the base of every total check.

import { describe, expect, it } from "vitest";
import { formatMoney, fromCents, toCents } from "../../src/lib/money.js";

describe("money: toCents", () => {
  it.each([
    [0, 0],
    [12, 1200],
    [12.34, 1234],
    ["1250.50", 125050],
    [0.1 + 0.2, 30], // float noise must not leak into cents
    [1.005, 101], // half-up rounding, not banker's or float truncation
    [2.675, 268],
    [-5.5, -550],
  ])("%s → %s cents", (input, cents) => {
    expect(toCents(input as number | string)).toBe(cents);
  });
});

describe("money: fromCents", () => {
  it.each([[0, "0.00"], [5, "0.05"], [123456, "1234.56"], [-250, "-2.50"]])("%s → %s", (cents, out) => {
    expect(fromCents(cents)).toBe(out);
  });

  it("round-trips with toCents", () => {
    for (const v of ["0.01", "19.99", "1375.00", "99999.99"]) expect(fromCents(toCents(v))).toBe(v);
  });
});

describe("money: formatMoney", () => {
  it("formats USD by default", () => {
    expect(formatMoney(137500)).toBe("$1,375.00");
  });

  it("formats other currencies", () => {
    expect(formatMoney(1050, "EUR")).toBe("€10.50");
    expect(formatMoney(1050, "GBP")).toBe("£10.50");
  });

  it("falls back to a plain code + amount for an invalid currency code", () => {
    expect(formatMoney(1234, "US")).toBe("US 12.34");
  });
});
