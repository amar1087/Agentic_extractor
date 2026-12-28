// tests/unit/helpers-misc.test.ts
// PURPOSE: Small pure helpers: ingestion source and file-type checks, reminder
// due-date maths.

import { describe, expect, it } from "vitest";
import { isSupportedMime, sourceTypeFor } from "../../src/ingestion/ingest.js";
import { daysFromDue, kindFor } from "../../src/reminders/agent.js";

describe("ingestion: source type and supported files", () => {
  it.each([
    ["application/pdf", "UPLOAD", "EMAIL_PDF"],
    ["image/png", "GMAIL", "EMAIL_IMAGE"],
    ["image/jpeg", "API", "EMAIL_IMAGE"],
    ["text/plain", "UPLOAD", "EMAIL_TEXT"],
    ["text/plain", "GMAIL", "EMAIL_TEXT"],
    ["text/plain", "API", "API"],
    [undefined, "UPLOAD", "EMAIL_TEXT"],
  ] as const)("%s via %s → %s", (mime, source, type) => {
    expect(sourceTypeFor(mime, source)).toBe(type);
  });

  it.each(["application/pdf", "image/png", "image/jpeg", "image/jpg", "text/plain"])("supports %s", (m) => {
    expect(isSupportedMime(m)).toBe(true);
  });

  it.each(["application/zip", "text/html", "image/gif", "application/msword", undefined])("rejects %s", (m) => {
    expect(isSupportedMime(m)).toBe(false);
  });
});

describe("reminders: due-date maths", () => {
  const now = new Date("2026-06-15T23:30:00Z");

  it.each([
    ["2026-06-15", 0],
    ["2026-06-18", -3],
    ["2026-06-08", 7],
    ["2026-05-16", 30],
  ])("due %s → %i days from due (positive = overdue)", (due, days) => {
    expect(daysFromDue(new Date(`${due}T00:00:00Z`), now)).toBe(days);
  });

  it("counts calendar days in UTC, ignoring the time of day", () => {
    expect(daysFromDue(new Date("2026-06-14T23:59:00Z"), new Date("2026-06-15T00:01:00Z"))).toBe(1);
  });

  it("maps a stage offset to the reminder kind", () => {
    expect(kindFor(-3)).toBe("UPCOMING");
    expect(kindFor(0)).toBe("DUE_TODAY");
    expect(kindFor(7)).toBe("OVERDUE");
  });
});
