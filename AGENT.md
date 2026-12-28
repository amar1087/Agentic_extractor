# AGENT.md

Guidance for AI coding agents (Claude Code and others) working in this repository.
`README.md` covers setup and deployment for humans; this file covers what an agent
needs to change code safely.

## What this is

A multi-agent accounts-payable system. Invoices arrive by Gmail, upload or API, and a
LangGraph.js state machine of single-purpose agents extracts, validates and verifies
them with a local LLM (Ollama). Exceptions pause for human review, and a collections
agent sends payment reminders.

- **API + worker:** Node 20+, TypeScript (ESM, `NodeNext`), Express 5, Prisma 7 on Postgres
- **Agents:** `@langchain/langgraph` with a `PostgresSaver` checkpointer
- **UI:** `web/`, React 19 + Vite + Tailwind 4 + React Router 7 (a pnpm workspace package)
- **Package manager:** pnpm only. Never use npm or yarn, and never commit a different lockfile.

## Commands

```bash
docker compose up -d              # Postgres on :5433
pnpm install
pnpm prisma migrate deploy && pnpm prisma generate
pnpm seed                         # idempotent: demo org, admin user, vendor whitelist
pnpm dev                          # API :3000 + UI :5173
pnpm typecheck                    # API type check; run after every backend change
pnpm --dir web build              # UI type check + build; run after every web/ change
pnpm test                         # Vitest unit + integration (needs Postgres; no Ollama)
pnpm test:e2e                     # Playwright dashboard journeys (needs Postgres)
pnpm test:graph                   # end-to-end graph smoke test (needs DB + Ollama)
pnpm build                        # full production build (API + web)
```

There is no linter yet. **Your verification is `pnpm typecheck`, `pnpm test`, the `web`
build, and `pnpm test:e2e` for UI changes.** Add or update tests with every behaviour
change; see `tests/README.md` for the layout and helpers. Tests use a fake LLM, so use
`pnpm test:graph` only to check a real model. If Postgres isn't running, say so; don't
report a check as passed when you skipped it.

## Layout

| Path | What |
|---|---|
| `src/agent/graph.ts` | Graph wiring, routing functions, `instrument()` telemetry, `runJob` / `resumeJob` |
| `src/agent/state.ts` | `AgentState`, the single state object every node reads and updates |
| `src/agent/nodes/*` | One file per agent: parse, extract, validate, verify, hitl, store, rejected |
| `src/validation/schema.ts` | Zod `Invoice` schema, the contract for LLM output |
| `src/validation/engine.ts` | Pure Decimal.js financial rules (no DB access) |
| `src/llm/client.ts` | `chatJSON()`, the only way code talks to a model |
| `src/lib/money.ts` | The only place amounts convert between numbers and integer cents |
| `src/ingestion/` | SHA-256-idempotent ingestion; Gmail OAuth and sync |
| `src/reminders/` | Collections agent and mailer (Gmail, then SMTP, then preview fallback) |
| `src/events/bus.ts` | `recordEvent` / `updateJob` and the SSE fan-out |
| `src/server/` | Express app, `/api` routes, auth, background schedulers |
| `src/config.ts` | The only place `process.env` is read (except `db/client.ts`) |
| `src/generated/prisma/` | **Generated.** Never edit; run `pnpm prisma generate` |
| `prisma/schema.prisma` | DB schema; migrations live in `prisma/migrations/` |
| `web/src/pages/*`, `web/src/lib/api.ts` | Dashboard pages and the typed API client |
| `samples/` | Demo invoices, one per graph path; `{{DATE:+5}}` is relative to today |
| `infra/` | Placeholder for the AWS path (CDK and Docker); currently empty |

## Graph flow

```
START → PARSE → EXTRACT → VALIDATE → VERIFY → STORE → END
                   ↑          │          ├─ DUPLICATE → REJECTED → END
                   └─ retry ──┘          ▼
        retries exhausted / unknown vendor / policy / parse failure
                              ▼
                     HUMAN_REVIEW (interrupt)
          APPROVE → STORE · APPROVE_AND_WHITELIST → VERIFY · REJECT → REJECTED
```

- `thread_id` = `jobId`. A run paused at `HUMAN_REVIEW` is checkpointed in Postgres
  (schema `langgraph`) and survives restarts, and `resumeJob` continues it with
  `new Command({ resume: decision })`.
- `retryCount` counts attempts, so `maxRetries = 2` allows 3 extraction attempts.

## Rules when changing code

### Agents and state
- A node takes the full `AgentStateType` and returns **only the fields it changes**.
  Every node must set `status`, and should set `note`, a one-line summary the UI shows.
- State must stay JSON-serialisable (it's checkpointed). No `Date`, `Decimal`, class
  instances or functions in state.
- New `status` values need an entry in `OUTCOMES` in `graph.ts`; otherwise the
  timeline shows a raw status instead of PASS/FAIL/ESCALATE.
- When you add a node, wrap it in `instrument(...)` and add it to the routing maps.
  If it can be a target of `HUMAN_REVIEW`'s `Command`, add it to that node's `ends`.
- Changing `AgentState` shape affects in-flight checkpoints. Keep new fields
  optional-tolerant (nodes must cope with `undefined` from older checkpoints).

### LLM
- All model calls go through `chatJSON()` with a JSON schema. Don't add another
  HTTP client or call Ollama directly.
- Validate model output with the Zod schema before trusting it. Bad output is an
  expected path (retry, then human review), not an exception to swallow.
- The default model is small (`qwen2.5:7b`). Keep prompts explicit and schemas
  tight, and keep `temperature` low.
- The LLM may be unreachable (tunnel down). Extraction must fall through to the review
  queue, and reminder drafts must fall back to a template, never crash.

### Money and validation
- Never use JS floating-point arithmetic on amounts. Use `decimal.js` for maths and
  `toCents`/`fromCents` in `src/lib/money.ts` at the DB boundary. Amounts are stored as
  integer cents.
- Compare money at 2 decimal places (`eq2` in `engine.ts`).
- `validation/engine.ts` stays pure (no DB, no I/O, `now` injected). Rules that need
  the DB, like invoice-number uniqueness, belong in the VERIFY node.

### Multi-tenancy and security
- Every query in a route handler must be scoped by `req.auth!.orgId` from the verified
  JWT, never by an org ID from the request body or query. The SSE stream filters by
  org too, so keep that check.
- Gmail refresh tokens are encrypted with `src/auth/crypto.ts` (`ENCRYPTION_KEY`).
  Never store or log them in plaintext.
- Never commit `.env`, never print secrets in logs, and add new env vars to
  `config.ts`, `.env.example` and, if needed in prod, `render.yaml`.

### Database
- Schema change: edit `prisma/schema.prisma`, then run
  `pnpm prisma migrate dev --name <change>`, which creates a new migration folder.
  Never edit an existing migration that has been applied.
- Prisma Client is generated into `src/generated/prisma` and imported from
  `../generated/prisma/client.js`, not `@prisma/client`.
- Production runs `prisma migrate deploy` and the seed on every start (`start:prod`),
  so the seed must stay idempotent.

### TypeScript and style
- ESM with `NodeNext`: relative imports **must** end in `.js` (e.g.
  `import { prisma } from "../db/client.js"`), even from `.ts` files.
- `strict` is on. Avoid new `any`; the existing `as any` casts are at LangGraph and
  Prisma JSON boundaries only.
- Files start with a `// src/path.ts` + `// PURPOSE:` header comment. Keep that pattern
  for new files, and keep comments about *why*, not *what*.
- Match surrounding style. `src/validation/` uses single quotes and 4-space indent,
  and most other files use double quotes and 2-space indent.

### Web UI
- All requests go through `web/src/lib/api.ts` with relative `/api/...` paths (Vite
  proxies locally, and `web/vercel.json` rewrites in production to keep cookies
  first-party). Don't hardcode the API host.
- Live updates come from the SSE stream via `web/src/lib/live.tsx`. Don't add polling.
- If you change an API response shape, update the types in `web/src/lib/api.ts` and
  the consuming pages in the same change.

## Deployment notes

- Vercel serves `web/` and Render runs the API from the Docker image (`render.yaml`),
  with Ollama reached through an authenticated tunnel set in `LLM_BASE_URL`
  (`https://user:pass@host`; `client.ts` moves credentials into a header).
- Render's health check is `/api/healthz` (plain liveness), and `/api/health` reports
  DB and LLM status.
- Render free-tier disks are wiped on deploy, so don't rely on `storage/` for anything
  that must persist.

## Working agreements

- Keep changes minimal and scoped to the request. Don't reformat or rename unrelated code.
- Don't add dependencies without saying why. Install with `pnpm add` (or
  `pnpm --dir web add` for the UI).
- Don't run `git push`, deploy, or `prisma migrate reset` without asking.
- When unsure about a library API (LangGraph, Prisma 7, Zod 4, Express 5, all recent
  majors), check the installed version in `node_modules` rather than relying on memory.
