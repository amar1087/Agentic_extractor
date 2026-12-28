// tests/helpers/global-db.ts
// PURPOSE: Vitest globalSetup for the integration project (and reused by the
// Playwright server): creates the test database if it's missing and applies every
// Prisma migration to it.

import { execSync } from "child_process";
import pg from "pg";

export async function prepareDatabase(url: string) {
  const dbName = new URL(url).pathname.slice(1);
  if (!/test/i.test(dbName)) {
    throw new Error(`Refusing to run tests against "${dbName}": the database name must contain "test"`);
  }

  const admin = new URL(url);
  admin.pathname = "/postgres";
  admin.search = "";
  const client = new pg.Client({ connectionString: admin.toString() });
  try {
    await client.connect();
  } catch (err: any) {
    throw new Error(`Tests need Postgres at ${admin.host} (docker compose up -d): ${err.message}`);
  }
  const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (!rowCount) await client.query(`CREATE DATABASE "${dbName}"`);
  await client.end();

  execSync("pnpm exec prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
}

export default async function setup() {
  await prepareDatabase(process.env.TEST_DATABASE_URL ?? "postgresql://agentuser:localpassword@localhost:5433/agentic_test");
}
