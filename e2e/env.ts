// e2e/env.ts
// PURPOSE: Shared settings for the Playwright server and specs.

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3100);
// The test server has known passwords, so it only listens on loopback
export const E2E_HOST = "127.0.0.1";

export const E2E_ENV = {
  NODE_ENV: "test",
  PORT: String(E2E_PORT),
  DATABASE_URL: process.env.E2E_DATABASE_URL ?? "postgresql://agentuser:localpassword@localhost:5433/agentic_e2e_test",
  JWT_SECRET: "e2e-jwt-secret-not-for-production",
  ENCRYPTION_KEY: "0".repeat(63) + "2",
  STORAGE_DIR: "storage-e2e",
  APP_URL: `http://${E2E_HOST}:${E2E_PORT}`,
  LLM_PROVIDER: "ollama",
  LLM_MODEL: "qwen2.5:7b",
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  INGEST_LIMIT_PER_HOUR: "1000",
};

export const USERS = {
  admin: { email: "admin@e2e.test", name: "Ada Admin", role: "admin", password: "admin-password-123" },
  reviewer: { email: "reviewer@e2e.test", name: "Remy Reviewer", role: "reviewer", password: "reviewer-password-123" },
  viewer: { email: "viewer@e2e.test", name: "Vic Viewer", role: "viewer", password: "viewer-password-123" },
} as const;

export type RoleName = keyof typeof USERS;
