# Document extraction and review

A small Next.js + Express + Prisma 7 + Neon PostgreSQL + Upstash Redis/BullMQ + Gemini SDK app. PostgreSQL is authoritative; Redis is a rebuildable delivery mechanism. All four original fixture PDFs are included. Seed only version 1.

## Run (no Docker)

Requirements: Node.js 22.12+ (or a supported newer LTS), Poppler (`pdftotext` on PATH), a Neon database, an Upstash Redis database, and a Gemini API key. Ubuntu/WSL: `sudo apt install poppler-utils`; macOS: `brew install poppler`; native Windows: install Poppler and add its bin directory to PATH. Verify with `pdftotext -v`.

1. Create a fresh database at https://console.neon.tech/ and copy both the pooled and direct PostgreSQL connection strings from Connect. Keep the TLS parameters provided by Neon.
2. Create a dedicated Redis database at https://console.upstash.com/ (free tier is suitable for a short demo), leave eviction disabled, and copy its TCP/TLS URL (`rediss://default:PASSWORD@HOST:6379`). Do not use the HTTPS REST URL or REST token for BullMQ.
3. Create an API key at https://aistudio.google.com/apikey. The default is `gemini-3.5-flash-lite`, subject to project/model free-tier eligibility and quotas. You can change `GEMINI_MODEL` to another structured-output-capable model available to your project. No OpenAI key is used.
4. Copy `.env.example` to `.env` at project root (PowerShell: `Copy-Item .env.example .env`; Bash: `cp .env.example .env`). Fill all credentials. Never commit `.env`.

```sh
npm install
npm run generate
npm run db
npm run seed
```

`generate` creates Prisma's typed client; `db` deploys the checked-in initial migration (including SQL check constraints) using `DIRECT_URL`; runtime uses the pooled `DATABASE_URL` via Prisma's pg driver adapter. Use a fresh Neon database, not a database with pre-existing tables from the previous project. `npm run studio` optionally opens Prisma Studio. The app does not use a separate `pg.Pool` or a local Postgres/Redis service.

Open three terminals in the project root: `npm run api`, `npm run worker`, `npm run web`. Visit http://localhost:3000. Open the invoice, review all five fields, then upload `fixtures/documents/invoice-001.v2.pdf` through Upload new version. Expect three carried reviews and two pending (due date and total). The report's household income is intentionally missing. `npm test` runs deterministic validation/fixture tests; `npm run check` checks TypeScript after generation. Set `NEXT_PUBLIC_API_URL` in frontend/.env.local if using a different API URL.

**Free-tier caveats:** BullMQ's worker uses Redis commands even when idle. Worker concurrency is 1, drainDelay 30 seconds, and stalled checks every 60 seconds. The database dispatch loop runs every 5s, and the lease recovery loop every 10s. Stop the worker (Ctrl+C) after your demo, monitor Upstash command usage and Gemini quotas, and do not assume the free tiers support 24/7 production workloads. Neon may wake from idle and the first upload can take longer. A quota failure from Gemini is recorded as a failed extraction, retryable through the UI. Do not send private client documents through a free LLM tier without appropriate privacy controls.

## API

- GET /documents: list latest version and progress.
- POST /documents: multipart `type`, `file`, optional `title`; returns 202.
- POST /documents/:id/versions: multipart `file`; returns 202, or 409 while current version is queued/extracting.
- GET /documents/:id?version=1: full version, parsed text, fields, previous values and reviews. Omit query for latest.
- GET /documents/:id/progress: current version counts. Categories are mutually exclusive: carried reviews retain their original approved/corrected status in detail, but count only as carried_over.
- POST /values/:id/review: JSON `{ "action":"approve", "revision":0 }` or `{ "action":"correct", "value":"USD 5230.29", "note":"...", "revision":0 }`. Use the revision from GET. Gaps cannot be approved but can be manually corrected. Historical values are read-only.
- POST /documents/:id/retry: requeue failed current version. Successful versions are immutable as extractions; their current reviews can be edited until a newer version arrives.

## Data and consistency

`documents` has many `document_versions`; latest is greatest version number. Versions store original PDF bytes, parsed text, status, generation, ownership token and lease. `extracted_values` has one row per expected field per version, constrained unique. `reviews` holds the current human decision (including reviewed value even for approval), a revision for optimistic concurrency, and an optional carried-from pointer. `extraction_runs` retains per-attempt prompt, raw response, error/outcome. Previous value pointers refer to the most recent successfully extracted earlier version (failed versions have no values).

Upload commits PDF and queued status in one transaction, then responds. No Redis/LLM call on request path. The worker runs independent database lease-recovery (10s) and Redis dispatch (5s) loops. The dispatch loop scans queued rows and enqueues deterministic `versionId-generation` jobs, with completed and failed Redis jobs removed. Atomic conditional update claims a queued version. A 45-second DB lease, renewed every 10 seconds, protects work; after expiry the reconciler records an abandoned run and marks the version failed/retryable. A unique run token fences stale workers; commits and failures check ownership. Prisma ORM handles normal CRUD and transactions; small parameterized raw SQL queries handle row locks, atomic claims and database-clock lease checks. Each success transaction inserts values, copies reviews and updates status together. A crash after commit cannot duplicate values. A crash before commit leaves no partial values. Explicit retry increments generation so old jobs cannot claim new work. Redis flush loses deliveries, not PDFs/reviews/status; queued rows are republished and expired extracting rows become visibly failed. This is at-least-once execution, not exactly-once provider billing. A crash between provider response and logging can lose that response, but not committed outcomes. If PostgreSQL is unavailable uploads fail rather than falsely acknowledging persistence.

## Evidence and review decisions

LLM structured outputs are validated against expected field types. Poppler text is canonicalized once at parse time (horizontal layout whitespace collapsed and line-edge spaces trimmed), then stored. Quotes must be exact substrings of this version-specific stored text, including remaining whitespace. A missing, duplicate, invalid typed or ungrounded field becomes a null gap with reason. This does not prove semantic entailment (e.g. a real quote with an incorrect number), so human review remains mandatory. Prompt asks for shortest supporting quote and reuse of earlier evidence where valid. Carry-over matches field and quote normalized for Unicode NFC and whitespace only, never position. Preserve the old reviewed value even if a new model interpretation differs while the evidence is unchanged; original new extraction remains visible. If quote boundaries differ materially, re-review conservatively. Gaps without evidence never carry over, even if manually corrected. Reviews are frozen once a revision is uploaded; document row locking serializes upload, review and extraction finalization. Prior values and their reviews remain readable. Corrections are annotations rather than replacements. Current review edits overwrite the current decision, not an append-only audit history. All money is a currency + decimal string, avoiding float arithmetic; dates are ISO, percentages include `%`.

## Manual failure checks

1. Stop worker, upload: API returns 202, status queued. Restart worker: extraction resumes.
2. Simulate unavailable Redis by stopping the worker or starting it with an invalid Redis endpoint; upload still accepts. Restore the correct endpoint and restart the worker: queued row is dispatched.
3. Kill worker mid-extraction, run `FLUSHALL` in the Upstash console CLI for your dedicated test database ONLY (or use its flush database control), then restart worker. Within roughly 45–55 seconds of the last successful heartbeat (assuming Neon is available), status becomes failed/retryable or extracted if already committed. Click Retry. Verify existing reviewed documents retain values.
4. Submit two revision uploads while prior version is queued/extracting: 409. Submit a review against a historical version: 409.
5. Try stale review revision: 409. Force an invalid Gemini API key: visible failed; restore key, restart worker, retry.
6. Review version 1 invoice; upload v2; verify pending=2, carried_over=3. Open v1 and verify original data. These are manual integration scenarios, not claimed automated results.

## Scope and scaling

Polling every 2.5 seconds is enough for a reviewer tool. PDFs capped at 5 MiB and 120 KB parsed text; no OCR, authentication/authorization, tenancy, append-only review history, object storage, full visual highlighting, or production monitoring. Before real use add auth, privacy/retention controls, file sandboxing, rate limits, secure DB/Redis/TLS and secret management. Never use client PDFs with an LLM without suitable data handling agreements. At 10,000 documents use object storage, indexed/paged work claims, queue backlog limits, controlled worker concurrency/provider quotas, pagination and incremental polling, and structured observability. Add integration tests with isolated PostgreSQL/Redis, a mock LLM for crash cases, and live-model fixture regression tests. No claim of deterministic LLM output; the prompt and validation reduce but do not eliminate variability.
