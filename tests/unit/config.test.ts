// tests/unit/config.test.ts
// PURPOSE: How src/config.ts reads and validates the environment.

import { afterEach, describe, expect, it, vi } from "vitest";

// config.ts reads process.env once at import, so each case re-imports it
async function loadConfig(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
  return (await import("../../src/config.js")).config;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config", () => {
  it.each([
    ["true", true], ["1", true], ["YES", true], [" on ", true],
    ["false", false], ["0", false], ["no", false], ["Off", false],
    ["", undefined],
  ])("LLM_THINK=%j → %s", async (raw, expected) => {
    expect((await loadConfig({ LLM_THINK: raw })).llm.think).toBe(expected);
  });

  it("ignores an unrecognised LLM_THINK with a warning instead of guessing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await loadConfig({ LLM_THINK: "maybe" })).llm.think).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('LLM_THINK="maybe"'));
  });

  it("strips a trailing slash from LLM_BASE_URL", async () => {
    expect((await loadConfig({ LLM_BASE_URL: "https://llm.example.test/" })).llm.baseUrl).toBe("https://llm.example.test");
  });

  it("refuses to start without JWT_SECRET", async () => {
    await expect(loadConfig({ JWT_SECRET: "" })).rejects.toThrow(/Missing required env var JWT_SECRET/);
  });

  it("parses numeric settings", async () => {
    const cfg = await loadConfig({ PORT: "4100", LLM_CONCURRENCY: "3", GMAIL_POLL_MINUTES: "15", SMTP_PORT: "465" });
    expect(cfg.port).toBe(4100);
    expect(cfg.llm.concurrency).toBe(3);
    expect(cfg.gmail.pollMinutes).toBe(15);
    expect(cfg.smtp.port).toBe(465);
  });
});
