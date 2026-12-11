# Agentic Extractor — Invoice Manager

**A team of AI agents that processes invoices end to end. With a local LLM (the default),
no invoice data has to leave your machine.**

Accounts payable is still painfully manual: reading PDFs, re-typing totals, checking
vendors and chasing due dates. Agentic Extractor hands each of those jobs to a
single-purpose agent. Invoices arrive by email, upload or API; a LangGraph.js state
machine extracts, audits and verifies them with a local model (Qwen 2.5 via Ollama);
anything uncertain pauses for a human; and a collections agent reminds the finance team
before and after each due date.

## Highlights

- **Multi-agent pipeline.** Intake, Extractor, Auditor, Compliance and Ledger agents,
  each doing one job, wired together as a LangGraph.js graph.
- **Self-correction.** The Auditor checks the arithmetic with exact decimal maths and
  sends specific errors back to the Extractor, which retries with that feedback.
- **Human in the loop.** Unknown vendors, policy failures and invoices that still fail
  after retries pause for review. You can approve, approve and whitelist the vendor, or
  reject, and the run resumes exactly where it stopped.
- **Durable runs.** Graph state is checkpointed in Postgres, so a paused invoice
  survives restarts.
- **Private by default.** Extraction runs on a local model through Ollama. Any
  OpenAI-compatible server also works, but note that a hosted endpoint receives the
  invoice text and images, so keep `LLM_BASE_URL` local if data must stay on your machine.
- **Many input types.** Text-based PDFs, plain text, email bodies and images (with a
  vision model). Scanned PDFs without a text layer aren't OCR'd yet; they go to human
  review, so send scans as images.
- **Payment reminders.** LLM-drafted reminders go out 3 days before, on, and 7 days after
  the due date, through Gmail or SMTP, with a template fallback if the model is offline.
- **Live dashboard.** Watch each agent step stream in over SSE, work the review queue,
  and track the ledger, reminders and vendor whitelist.
- **Safe ingestion.** SHA-256 content hashing makes ingestion idempotent, so the exact
  same file is never processed twice, and the Compliance agent rejects a repeated
  invoice number before it reaches the ledger.

## Screenshots

<!--
  Add screenshots to docs/screenshots/ and uncomment the lines below.
  Suggested shots: the Overview page, a run's live timeline on Agent runs,
  the Review queue with an escalated invoice, and the Invoices ledger.

![Overview dashboard](docs/screenshots/overview.png)
![Live agent run timeline](docs/screenshots/agent-run.png)
![Human review queue](docs/screenshots/review.png)
![Invoice ledger](docs/screenshots/invoices.png)
-->

_Screenshots and a short demo video are coming soon._

## How it works

```
  Gmail / upload / API
          │  SHA-256 idempotency
          ▼
  Intake ─▶ Extractor ─▶ Auditor ─▶ Compliance ─▶ Ledger
  (PARSE)   (EXTRACT)  ▲ (VALIDATE)  (VERIFY)      (STORE)
                       └─ retry with feedback ┘      │
                    retries exhausted / unknown vendor / policy
                                  ▼
                       Human reviewer (interrupt, checkpointed in Postgres)
                       approve → Ledger · whitelist → Compliance · reject

  Ledger (unpaid) ──▶ Collections agent: -3d · due · +7d reminders (LLM-drafted)
```

| Agent | Graph node | What it does |
|---|---|---|
| Intake | `PARSE` | Reads the PDF, email or text and prepares it for extraction (images go straight to the vision model) |
| Extractor | `EXTRACT` | Asks the LLM for structured invoice data against a strict Zod schema |
| Auditor | `VALIDATE` | Checks line items, subtotal, tax and total with Decimal.js; on failure, sends the errors back to the Extractor (up to 3 attempts by default) |
| Compliance | `VERIFY` | Checks the vendor whitelist, tenant policy and duplicate invoice numbers |
| Human reviewer | `HUMAN_REVIEW` | Pauses the graph until someone approves, whitelists or rejects |
| Ledger | `STORE` | Records the invoice (amounts as integer cents) for payables tracking |
| Collections | scheduler | Drafts and sends payment reminders around each due date |

## Tech stack

- **Backend:** TypeScript (ESM), Node 20+, Express 5, Prisma 7, PostgreSQL
- **Agents:** LangGraph.js with the Postgres checkpointer, Zod 4, Decimal.js
- **LLM:** Ollama with `qwen2.5:7b` (and `qwen2.5vl:7b` for images), or any OpenAI-compatible server
- **Integrations:** Gmail API (OAuth), Nodemailer for SMTP
- **Frontend:** React 19, Vite, Tailwind CSS 4, React Router 7, Recharts
- **Tooling:** pnpm workspaces, Docker Compose for local Postgres

## Run it locally

Prereqs: Docker Desktop, Node 20+, pnpm, [Ollama](https://ollama.com).

```bash
docker compose up -d                 # Postgres on :5433
ollama pull qwen2.5:7b               # extraction model (optional: qwen2.5vl:7b for images)
cp .env.example .env                 # fill JWT_SECRET, ENCRYPTION_KEY, SEED_ADMIN_PASSWORD
pnpm install
pnpm prisma migrate deploy && pnpm prisma generate
pnpm seed                            # demo org, admin user, vendor whitelist
pnpm dev                             # API on :3000 + UI on :5173
```

Upgrading from an older checkout that also started Redis? Run
`docker compose up -d --remove-orphans` once to stop and remove the old `agentic_redis`
container (the app never used it). Postgres data is not affected.

Open http://localhost:5173 and sign in with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`.
On **Agent runs → Samples**, each sample exercises a different path through the graph:

| Sample | What happens |
|---|---|
| `1-northwind-cloud` | Clean invoice from an approved vendor, straight through to the ledger |
| `2-globex-overdue` | Already past its due date, so it triggers an overdue reminder |
| `3-initech-unknown-vendor` | Vendor isn't whitelisted, so the graph pauses for a human |
| `4-umbrella-math-error` | The printed subtotal is wrong; the Auditor catches it, the Extractor retries, then it escalates |
| `5-acme-email-body` | No attachment: the invoice is the email text itself |

## What's where

| Path | What |
|---|---|
| `src/agent/graph.ts` | LangGraph wiring, PostgresSaver checkpointer, per-node telemetry |
| `src/agent/nodes/*` | The agents: parse, extract, validate, verify, hitl, store, rejected |
| `src/validation/` | Zod schema (LLM contract) and the Decimal.js rule engine |
| `src/ingestion/` | Idempotent ingestion; Gmail OAuth, polling and attachment pull |
| `src/reminders/` | Collections agent and mailer (Gmail → SMTP → preview fallback) |
| `src/server/` | Express API, SSE live stream, auth, background schedulers |
| `web/` | React + Vite + Tailwind dashboard |
| `samples/` | Demo invoices; `{{DATE:+5}}` placeholders are relative to today |

## API (all under `/api`, JWT cookie or `Authorization: Bearer`)

`POST /ingest` (multipart `file` or JSON `{text}`) · `GET /jobs/:id` · `GET /review` ·
`POST /review/:jobId/decision` `{action: APPROVE|REJECT|APPROVE_AND_WHITELIST, corrected?, reason?}` ·
`GET /invoices` · `POST /invoices/:id/payment` · `POST /invoices/:id/remind` · `POST /reminders/run` ·
`GET|PUT /config` · `GET /events/stream` (SSE)

## Gmail

Create an OAuth client (Web application) in Google Cloud, add
`http://localhost:3000/mailbox/oauth/google/callback` as a redirect URI, put the
client ID/secret in `.env`, then **Settings → Connect Gmail**. Scopes: `gmail.readonly`
(find invoices) and `gmail.send` (reminders). Without a mailbox or SMTP, reminders are
drafted and shown in the outbox but not emailed.

## Feedback

I'm looking for a few people to try this on sample or test invoices and tell me what
breaks or what's missing. Please open an issue on this repository with what you tried
and what happened. Don't attach real invoices that contain other people's financial data.
