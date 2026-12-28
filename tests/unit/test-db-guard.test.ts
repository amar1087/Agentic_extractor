// tests/unit/test-db-guard.test.ts
// PURPOSE: The guard that stops integration and e2e runs (which truncate every
// table) from touching anything but a disposable *_test database.

import { describe, expect, it } from "vitest";
import { assertTestDatabase } from "../helpers/global-db.js";

const url = (db: string) => `postgresql://u:p@localhost:5432/${db}?sslmode=require`;

describe("assertTestDatabase", () => {
  it.each(["agentic_test", "agentic_e2e_test", "ci2_test"])("accepts %s", (db) => {
    expect(assertTestDatabase(url(db))).toBe(db);
  });

  it.each([
    ["the app database", "agentic"],
    ["a name that only contains test", "testimonials"],
    ["test as a prefix", "test_agentic"],
    ["uppercase", "Agentic_TEST"],
    ["a quote", 'x"; DROP DATABASE agentic; --_test'],
    ["a space", "my%20db_test"],
  ])("rejects %s", (_label, db) => {
    expect(() => assertTestDatabase(url(db))).toThrow(/Refusing to run tests/);
  });
});
