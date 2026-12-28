# Tests

Two layers, both run in CI (`.github/workflows/test.yml`):

| Layer | Tool | What it covers | Command |
|---|---|---|---|
| Unit | Vitest | Money, the 5 validation rules, Zod/JSON schemas, the LLM client (thinking models, fences, malformed JSON, OpenAI mode), config, rate limiter, auth, encryption, queue, graph routing, PARSE / EXTRACT / VALIDATE nodes | `pnpm test:unit` |
| Integration | Vitest + Supertest + Postgres | Every API route and role, tenant isolation, Users screen rules, ingestion and idempotency, review decisions, the full agent chain (retries, unknown vendor, policies, duplicates, LLM down), reminders, Gmail sync, mailer fallbacks | `pnpm test:integration` |
| End to end | Playwright | Sign-in, role-based navigation, paste → agents → review queue → approve / reject → Payables, Users screen | `pnpm test:e2e` |

`pnpm test` runs unit and integration together; `pnpm test:coverage` adds a coverage report.

## No real model needed

Nothing calls Ollama. `tests/helpers/fake-llm.ts` is a tiny HTTP server that answers like
`/api/chat` (or `/v1/chat/completions`). Tests queue replies, including reasoning-model
shapes (`<think>` blocks, an empty `content` with the answer in `thinking`), and assert
on the prompts the agents sent. The Playwright server uses `e2e/fake-llm.ts`, which
"extracts" the simple invoice format the specs paste in.

## Database

Integration and end-to-end tests need Postgres. They create their own databases and
**truncate every table**, so they refuse to run unless the database name ends in `_test`
(lowercase letters, digits and underscores only).

```bash
docker compose up -d                 # Postgres on :5433, as for development
pnpm test                            # uses agentic_test on that server
pnpm exec playwright install chromium
pnpm test:e2e                        # builds the UI, uses agentic_e2e_test
```

Your `.env` is never used: test settings are fixed in `vitest.config.ts` and `e2e/env.ts`.
These variables, read only by the test harness, change where the tests run:

| Variable | Default | Used by |
| --- | --- | --- |
| `TEST_DATABASE_URL` | `postgresql://agentuser:localpassword@localhost:5433/agentic_test` | Vitest integration tests |
| `E2E_DATABASE_URL` | `postgresql://agentuser:localpassword@localhost:5433/agentic_e2e_test` | Playwright server |
| `E2E_PORT` | `3100` | Playwright server (listens on 127.0.0.1 only) |
| `PLAYWRIGHT_CHROMIUM_PATH` | unset | Use an installed Chromium instead of `playwright install` |

## Writing a test

- Unit tests live in `tests/unit/` and must not touch the database.
- Integration tests live in `tests/integration/`; start with `resetDb()` and build data
  with the helpers in `tests/helpers/db.ts` (`createOrgWithRoles`, `createLedgerInvoice`, ...).
- API tests mock `src/queue/queue.ts` so ingestion doesn't start background runs; graph
  tests call `runJob` / `resumeJob` directly.
- Use `makeInvoice()` from `tests/helpers/invoice.ts` and override only what the test is about.
