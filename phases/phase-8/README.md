# Phase 8 — Orbit as a configurable service (API, Postgres, connect for many users)

**Status: DRAFT** (opened 2026-12-05; pass 2, 2026-12-06, after a cut-down review; not reviewed)

Design only. No code, no programs, no tickets. Nothing here is binding until Gabriel says yes.

**Objective:** Orbit runs as one service on AWS ECS with its own Postgres on Supabase. Everything that today lives in `orbit.config.yaml`, in the state directory or in environment variables (jobs, sources, destinations, secrets, connected accounts, checkpoints, run history) lives in that database and is managed through an HTTP API. The `orbit` CLI becomes a client of that API: `orbit apply -f jobs.yaml` stores the jobs, and the service runs them from there. A host application such as Cosmos can let its own users connect their accounts (Google Drive, Notion, Gmail, ...) and start syncing, the way Pipedream Connect does.

## Why this phase exists

Phases 1 to 7 produce a good single-operator tool: one YAML file, one state directory, one `orbit serve`. Gabriel wants a hosted service that is configured by API, keeps all state in Postgres so a container can die and be replaced, and serves two kinds of caller:

1. **The operator** (Gabriel, a team). Defines connections and jobs, applies them with the CLI or the API, and watches runs.
2. **The host application's end users** (for example, users of Cosmos). The host asks Orbit for a short-lived connect token for one of its users; the user consents to a provider on a hosted page; the host then creates a sync for that account that writes to a destination the host chose. The host never touches provider tokens, and Orbit knows the host's users only as an opaque `owner` string (P6.7 D1).

## What already exists and is reused

| Existing piece | Phase 8 use |
|---|---|
| Vault with Postgres backend, AES-GCM key ring, leases, account events (`src/vault_pg.ts`, `src/vault.ts`, P6.7) | Becomes the accounts tables of the service database, unchanged in shape. |
| Hosted connect flow, account events (P6.8, `src/connect.ts`, `src/grant.ts`) | Becomes the end-user connect flow, fronted by connect tokens (P8.5). |
| Config schema and zod validation (`src/config.ts`) | The same schema validates a job at `apply` time. YAML stays the authoring format. |
| Run loop, checkpoint after ack, failure classes, rejects (`src/jobs.ts`, `src/state.ts`, `src/rejects.ts`) | Unchanged contract; the storage under it moves from files to Postgres (P8.1 D4). |
| Scheduler (`src/serve.ts`) | Replaced by a database-driven scheduler with leases (P8.6); the per-job loop semantics stay. |
| Connectors and catalog (Phase 7) | Unchanged. |

## Boundaries

- Connector behaviour (Cosmos, Rift, HTTP, Drive, ...) stays in Phases 4, 6 and 7.
- A web dashboard is out of scope. The API and CLI are the surface.
- Billing, plan quotas and operator SSO are out of scope (Q6).
- Row-level security is out of scope for v1: tenant isolation is enforced in the service (P8.1 D3), as P6.7 already decided for owners.

## Shape of the answer

```text
 operator ── orbit CLI ──┐                          ┌── Supabase Postgres (own project)
 host app (Cosmos) ──────┼──► Orbit API (ECS) ──────┤   tenants, api keys, connections, jobs,
 end user browser ───────┘    stateless, N tasks     │   secrets (encrypted), accounts (vault),
        (connect page)              │               │   checkpoints, runs, run events, leases
                                    ▼               └──────────────────────────────────────
                          Orbit workers (ECS)  ── claim due jobs with leases ──► sources / destinations
```

One container image, three roles chosen by command: `orbit api`, `orbit worker`, and `orbit migrate`. `orbit serve` (file mode) stays for the single-operator case.

## Subphases

| File | Role |
|------|------|
| [`PHASE8_P8.1_SERVICE_DATABASE_AND_TENANCY.md`](PHASE8_P8.1_SERVICE_DATABASE_AND_TENANCY.md) | **draft** (pass 2, 2026-12-06) P8.1, D1–D6: tables, references not values, tenancy, checkpoints and runs in Postgres, additive migrations. Amends P1.3, P6.7 |
| [`PHASE8_P8.2_CONTROL_API.md`](PHASE8_P8.2_CONTROL_API.md) | **draft** (pass 2, 2026-12-06) P8.2, D1–D5: `/v1` routes, two write paths (apply and secrets), API keys with two scopes, `node:http`. |
| [`PHASE8_P8.3_CLI_APPLY.md`](PHASE8_P8.3_CLI_APPLY.md) | **draft** (pass 2, 2026-12-06) P8.3, D1–D4: `login`, `apply`, `get`, `delete`, `secret`, `run`, `logs`; YAML as a manifest; `_env` rejected. Amends P1.1 D2, D3 |
| [`PHASE8_P8.4_CONNECTIONS_AND_SECRETS.md`](PHASE8_P8.4_CONNECTIONS_AND_SECRETS.md) | **draft** (pass 2, 2026-12-06) P8.4, D1–D6: named connections, encrypted write-only secrets, accounts as credentials, integrations as rows. Amends P1.1 D3 (`_env` rule) |
| [`PHASE8_P8.5_CONNECT_FOR_HOST_APPS.md`](PHASE8_P8.5_CONNECT_FOR_HOST_APPS.md) | **draft** (pass 2, 2026-12-06) P8.5, D1–D7: connect tokens, end-user accounts, a sync as a job with an owner, signed webhooks. Amends P6.8 |
| [`PHASE8_P8.6_WORKERS_AND_ECS_DEPLOYMENT.md`](PHASE8_P8.6_WORKERS_AND_ECS_DEPLOYMENT.md) | **draft** (pass 2, 2026-12-06) P8.6, D1–D6: DB-driven scheduler, leases with `SKIP LOCKED`, graceful stop, Supabase connection modes, ECS layout. Amends P5.1 to P5.3 |
| [`PHASE8_P8.7_IDP_CONNECTIONS_AND_WORKOS_PIPES.md`](PHASE8_P8.7_IDP_CONNECTIONS_AND_WORKOS_PIPES.md) | **draft** (2026-12-05) P8.7 — D1–D8; brokered connections: a generic `ConnectionProvider` seam, WorkOS Pipes first, so the broker runs consent, storage and refresh and Orbit only fetches tokens. Amends P8.4 D6, P8.5 D2 |

Build order proposal: P8.1 → P8.4 → P8.2 → P8.3 → P8.6 → P8.5 → P8.7. (Storage first, then secrets, then the API, then the CLI on top of it; workers before the end-user flow so that syncs can actually run.)

## Open questions

| Id | Question | Leaning |
|----|----------|---------|
| Q1 | One Supabase project, using only its Postgres, or also Supabase Auth for operators? | Postgres only. API keys for everything in v1. |
| Q2 | Key ring for secrets in production: env var `ORBIT_TOKEN_KEYS` from AWS Secrets Manager, or KMS envelope encryption? | The env key ring from Secrets Manager. KMS later, if ever. |
| Q3 | Does `orbit apply` delete jobs missing from the file? | No. Create and update only. Deleting is `orbit delete`. |
| Q4 | Are checkpoints moved to Postgres for all modes, or only in service mode? | Service mode only; file mode stays for the single-operator case (P8.1 D4). |
| Q5 | Which providers are launched for end users first? | Google Drive, Gmail, Notion, since P6.9 already covers the Google verification path. |
| Q6 | Plan limits per tenant or per owner? | Not in v1. No limits column, no enforcement. |
| Q7 | Supabase pooler: session mode (port 5432) or transaction mode (6543)? | Session or direct for workers; transaction mode for the API. See P8.6 D4. |
| Q8 | Native OAuth, brokered (WorkOS Pipes), or both per integration? | Both, per integration (P8.7). Brokered first for Drive, Gmail, Notion if Pipes offers them. |

## Cross-phase rules (proposed)

- Phase 8 amends, by listing and not by editing, P1.1 D2 and D3, P1.3 D1, P5.1 to P5.3 and P6.7 D5 and D6. File mode keeps working under the old rules.
- Secrets never appear in a list, get, log, event, run record or webhook payload, and a secret value is write-only through the API (P8.4 D3).
- No endpoint accepts a tenant id from the body when the API key already fixes it (P8.1 D3).
- Facts about Supabase, ECS and WorkOS come from their public documentation and have not been run against. They are marked `[unverified]` where a design depends on them.

## Pass 2 cuts (2026-12-06)

Removed, with the reason. P8.7 cites D numbers in P8.4 and P8.5, and those numbers are unchanged.

- **Two write paths for each resource.** `PUT` per resource and `POST /v1/apply` did the same job; `/plan` duplicated dry-run; `If-Match` guarded against nothing that apply's `spec_hash` did not already cover. Kept: apply, plus secret `PUT` (a manifest cannot carry a secret) and `PUT /v1/integrations` (P8.7 uses it).
- **`syncs` as a second resource.** A sync is a job with an `owner` (P8.5 D3 already said so). Kept as a route family over jobs.
- **The promise that existing configs apply unchanged.** False on arrival: `_env` is rejected and every existing config has `_env`. The legacy converter, the `--secrets-from-env` rewriter, and `orbit auth --api` (the connect flow already covers operator accounts) are cut.
- **Auto-detected local mode.** The CLI chose its target from which files existed. Now: credentials mean the API, `--local` forces file mode, and each command prints its mode.
- **Per-task rate limit, OpenAPI, audit table, cursors, `Idempotency-Key` on everything, `read` and `apply` scopes, `job_versions`, `diff` command, `--prune`.** No one needs them in v1. Kept: `Idempotency-Key` on `POST /v1/syncs` only, because a host retry must not duplicate a sync.
- **Per-tenant fairness, per-owner limits, a `limits` column.** Enforced limits that Q6 says are not in v1. Cut.
- **Retention sweeps (30 days, 1 year), the maintenance job type, LISTEN/NOTIFY, worker health port, autoscale on EMF lag, NAT address allow-list `[unverified]`.** Cut. Each is a fix for volume or ops the service does not have yet.
- **`{{owner}}` mapping field.** A templating feature to serve a per-user table design Cosmos has not decided. Cut.
- **Cosmos walkthrough and `account.connected`/`sync.paused` events.** The walkthrough repeated the flow. The two events duplicated the redirect and the pause.
- **Framework open question.** `src/connect.ts` and `src/grant.ts` already use `node:http`. Decided: no framework.
- **Contradictions fixed.** P8.1 D6 said the old build keeps running during a roll and also refuses a newer schema; it now refuses only an older one. P8.2 routes were missing `/v1/syncs`, `/v1/connect/tokens` and `/v1/integrations`, which P8.5 and P8.7 depend on; they are in.
