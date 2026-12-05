# Phase 8 — Orbit as a configurable service (API, Postgres, connect for many users)

**Status: DRAFT** (opened 2026-12-05, pass 1, not reviewed)

Design only. No code, no programs, no tickets. Nothing here is binding until Gabriel says yes.

**Objective:** Orbit runs as one service on AWS ECS with its own Postgres on Supabase. Everything that today lives in `orbit.config.yaml`, in the state directory or in environment variables (jobs, sources, destinations, secrets, connected accounts, checkpoints, run history) lives in that database and is managed through an HTTP API. The `orbit` CLI becomes a client of that API: `orbit apply -f jobs.yaml` stores the jobs, and the service runs them from there. A host application such as Cosmos can let its own users connect their accounts (Google Drive, Notion, Gmail, ...) and start syncing, the way Pipedream Connect does.

## Why this phase exists

Phases 1 to 7 produce a good single-operator tool: one YAML file, one state directory, one `orbit serve`. Gabriel wants a product: a hosted service that is configured by API, keeps all state in Postgres so a container can die and be replaced, and serves two kinds of caller:

1. **The operator** (Gabriel, a team). Defines connections (sources and destinations with the operator's own accounts and secrets) and jobs, applies them with the CLI or the API, and watches runs.
2. **The host application's end users** (for example, users of Cosmos). The host asks Orbit for a short-lived connect token for one of its users; the user consents to a provider in a hosted page; the host then creates a sync for that account that writes to a destination the host chose. This is the Pipedream Connect model: the host never touches provider tokens, and Orbit never needs to know the host's user model beyond an opaque `owner` string (P6.7 D1).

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
- A web dashboard UI is out of scope. The API and CLI are the surface; a UI can be built on the API later.
- Billing, quotas per plan, and SSO for the operator are out of scope (Q6).
- Row-level security in Postgres is out of scope for v1: tenant isolation is enforced in the service (P8.1 D3), as P6.7 already decided for owners.

## Shape of the answer

```text
 operator ── orbit CLI ──┐                          ┌── Supabase Postgres (own project)
 host app (Cosmos) ──────┼──► Orbit API (ECS) ──────┤   tenants, api keys, connections, jobs,
 end user browser ───────┘    stateless, N tasks     │   secrets (encrypted), accounts (vault),
        (connect page)              │               │   checkpoints, runs, run events, leases
                                    ▼               └──────────────────────────────────────
                          Orbit workers (ECS)  ── claim due jobs with leases ──► sources / destinations
```

One container image, three roles chosen by command: `orbit api`, `orbit worker`, and `orbit migrate`. `orbit serve` (file mode) stays for the single-operator case and is not removed.

## Subphases

| File | Role |
|------|------|
| [`PHASE8_P8.1_SERVICE_DATABASE_AND_TENANCY.md`](PHASE8_P8.1_SERVICE_DATABASE_AND_TENANCY.md) | **draft** (2026-12-05) P8.1 — D1–D6; schema on Supabase, tenancy, resources as versioned rows, checkpoints and run history in Postgres. Amends P1.3, P6.7 |
| [`PHASE8_P8.2_CONTROL_API.md`](PHASE8_P8.2_CONTROL_API.md) | **draft** (2026-12-05) P8.2 — D1–D6; `/v1` REST resources, API keys with scopes, idempotent apply, OpenAPI. |
| [`PHASE8_P8.3_CLI_APPLY.md`](PHASE8_P8.3_CLI_APPLY.md) | **draft** (2026-12-05) P8.3 — D1–D5; `orbit login`, `apply`, `diff`, `get`, `delete`, `secret`, `run`, `logs`; the YAML becomes a declarative manifest. Amends P1.1 D2, D3 |
| [`PHASE8_P8.4_CONNECTIONS_AND_SECRETS.md`](PHASE8_P8.4_CONNECTIONS_AND_SECRETS.md) | **draft** (2026-12-05) P8.4 — D1–D6; named connections for sources and destinations, secrets stored encrypted and referenced as `secret:`, accounts as credentials. Amends P1.1 D3 (`_env` rule) |
| [`PHASE8_P8.5_CONNECT_FOR_HOST_APPS.md`](PHASE8_P8.5_CONNECT_FOR_HOST_APPS.md) | **draft** (2026-12-05) P8.5 — D1–D7; connect tokens, end-user accounts, syncs created by the host, webhooks back to the host, the Cosmos example. Amends P6.8 |
| [`PHASE8_P8.6_WORKERS_AND_ECS_DEPLOYMENT.md`](PHASE8_P8.6_WORKERS_AND_ECS_DEPLOYMENT.md) | **draft** (2026-12-05) P8.6 — D1–D6; DB-driven scheduler, leases with `SKIP LOCKED`, graceful stop, Supabase connection modes, ECS task layout, secrets and migrations. Amends P5.1 to P5.3 |
| [`PHASE8_P8.7_IDP_CONNECTIONS_AND_WORKOS_PIPES.md`](PHASE8_P8.7_IDP_CONNECTIONS_AND_WORKOS_PIPES.md) | **draft** (2026-12-05) P8.7 — D1–D8; brokered connections: a generic `ConnectionProvider` seam, WorkOS Pipes first, so the broker runs consent, storage and refresh and Orbit only fetches tokens. Amends P8.4 D6, P8.5 D2 |

Build order proposal: P8.1 → P8.4 → P8.2 → P8.3 → P8.6 → P8.5 → P8.7. (Storage first, then secrets, then the API, then the CLI on top of it; workers before the end-user flow so that syncs can actually run.)

## Open questions

| Id | Question | Leaning |
|----|----------|---------|
| Q1 | One Supabase project, using only its Postgres, or also Supabase Auth for operators? | Postgres only. API keys for everything in v1; Supabase Auth adds a second identity system. |
| Q2 | Key ring for secrets in production: env var `ORBIT_TOKEN_KEYS` from AWS Secrets Manager, or KMS envelope encryption? | Start with the existing env key ring injected by ECS from Secrets Manager; design the key id so KMS can wrap later. |
| Q3 | Does `orbit apply` delete jobs missing from the file (declarative prune) or only create/update? | Create/update by default; `--prune` deletes, scoped by a `--project` label. |
| Q4 | Are checkpoints moved to Postgres for all modes, or only in service mode? | Service mode only; file mode stays for the single-operator case (P8.1 D4). |
| Q5 | Which providers are launched for end users first? | Google Drive, Gmail, Notion, since P6.9 already covers the Google verification path. |
| Q6 | Plan limits per tenant (jobs, accounts, rows per month)? | Not in v1; leave `tenants.limits jsonb` so it can be added without a migration. |
| Q8 | Native OAuth, brokered (WorkOS Pipes), or both per integration? | Both, per integration (P8.7). Brokered first for Drive, Gmail, Notion if Pipes offers them. |
| Q7 | Supabase pooler: session mode (port 5432) or transaction mode (6543)? | Session or direct for workers (advisory locks, `LISTEN`); transaction mode is fine for the API. See P8.6 D4. |

## Cross-phase rules (proposed)

- Phase 8 amends, by listing and not by editing, P1.1 D2 and D3, P1.3 D1, P5.1 to P5.3 and P6.7 D5 and D6. File mode keeps working under the old rules.
- Secrets never appear in a list, get, log, event, run record or webhook payload, and a secret value is write-only through the API (P8.4 D3).
- No endpoint accepts a tenant id from the body when the API key already fixes it (P8.1 D3).
- Facts about Supabase, ECS and Pipedream Connect come from their public documentation and have not been run against. They are marked `[unverified]` where a design depends on them.
