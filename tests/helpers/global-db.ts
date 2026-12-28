// tests/helpers/global-db.ts
// PURPOSE: Vitest globalSetup for the integration project (and reused by the
// Playwright server): creates the test database if it's missing and applies every
// Prisma migration to it.

import { execSync } from "child_process";
import pg from "pg";

// Tests truncate every table, so only accept a database that is clearly disposable:
// a plain identifier ending in "_test" (agentic_test, agentic_e2e_test, ...). The
// strict shape also makes the name safe to quote into CREATE DATABASE below.
const TEST_DB_NAME = /^[a-z][a-z0-9_]*_test$/;

/** Returns the database name, or throws if the URL doesn't point at a test database. */
export function assertTestDatabase(url: string): string {
  const dbName = decodeURIComponent(new URL(url).pathname.slice(1));
  if (!TEST_DB_NAME.test(dbName)) {
    throw new Error(`Refusing to run tests against "${dbName}": use a database whose name ends in "_test" (lowercase letters, digits, underscores)`);
  }
  return dbName;
}

export async function prepareDatabase(url: string) {
  const dbName = assertTestDatabase(url);

  // Same server and connection options (sslmode etc.), maintenance database
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(`Tests need Postgres at ${admin.host} (docker compose up -d): ${(err as Error).message}`);
  }
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (!rowCount) {
      try {
        await client.query(`CREATE DATABASE "${dbName}"`);
      } catch (err) {
        // 42P04 duplicate_database: another run created it between the check and here
        if ((err as { code?: string }).code !== "42P04") throw err;
      }
    }
  } finally {
    await client.end();
  }

  execSync("pnpm exec prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
}

export default async function setup() {
  await prepareDatabase(process.env.TEST_DATABASE_URL ?? "postgresql://agentuser:localpassword@localhost:5433/agentic_test");
}
