// vitest.config.ts
// PURPOSE: Two test projects.
//   unit        — pure logic and agents against a fake LLM; no database needed
//   integration — API, graph, reminders and Gmail sync against a real Postgres
// Integration tests TRUNCATE every table, so they refuse to run unless the database
// name contains "test". Point TEST_DATABASE_URL at a throwaway database.

import { defineConfig } from "vitest/config";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://agentuser:localpassword@localhost:5433/agentic_test";

// Fixed, test-only values: tests must never depend on a developer's .env
const env = {
  NODE_ENV: "test",
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: "test-jwt-secret-not-for-production",
  ENCRYPTION_KEY: "0".repeat(63) + "1",
  STORAGE_DIR: "storage-test",
  APP_URL: "http://app.test",
  LLM_PROVIDER: "ollama",
  LLM_BASE_URL: "http://127.0.0.1:9", // each test points config.llm.baseUrl at its own fake server
  LLM_MODEL: "qwen2.5:7b",
  LLM_VISION_MODEL: "qwen2.5vl:7b",
  LLM_THINK: "",
  LLM_CONCURRENCY: "1",
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  SMTP_HOST: "",
  INGEST_LIMIT_PER_HOUR: "20",
};

export default defineConfig({
  test: {
    env,
    restoreMocks: true,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["tests/helpers/global-db.ts"],
          // one shared database, so files run one after another
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/generated/**", "src/seed.ts", "src/test-graph.ts", "src/server/index.ts"],
    },
  },
});
