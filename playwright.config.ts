// playwright.config.ts
// PURPOSE: Browser tests of the dashboard's main journeys. Playwright builds the UI,
// then starts e2e/server.ts: the real API on a throwaway database with a fake model.
//   pnpm test:e2e            (needs Postgres; see tests/README.md)

import { defineConfig, devices } from "@playwright/test";
import { E2E_HOST, E2E_PORT } from "./e2e/env.js";

export default defineConfig({
  testDir: "e2e",
  // one shared database and one in-process job queue: run specs one at a time
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://${E2E_HOST}:${E2E_PORT}`,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    // a preinstalled Chromium can be used instead of `playwright install`
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {},
  },
  webServer: {
    command: "pnpm build:web && tsx e2e/server.ts",
    url: `http://${E2E_HOST}:${E2E_PORT}/api/healthz`,
    // always start our own: a server already on this port may not have the e2e seed
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
