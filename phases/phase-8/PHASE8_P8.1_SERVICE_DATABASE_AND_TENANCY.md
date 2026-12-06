# P8.1 Service database and tenancy

Status: DONE (pass 2, 2026-12-06). Not reviewed. No D is BINDING.
Depends on: [P6.7](../phase-6/PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md) (vault schema, `orbit` schema, migrations by version), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) (checkpoint after ack).
Feeds: P8.2, P8.4, P8.5, P8.6.

## Design explained

One Postgres database, owned by Orbit alone: a Supabase project used as plain Postgres (no Supabase Auth, PostgREST or realtime). Every piece of state a task needs to resume lives there, so any ECS task can die and be replaced. The schema is the `orbit` schema that `src/vault_pg.ts` already creates and versions; this phase adds migration steps after its last one.

## Decisions

### D1 — Tables

| Table | Holds |
|---|---|
| `tenants` | `id`, `name`, `allowed_redirects text[]`, `webhook_url`, `webhook_secret` (secret reference), `created_at`. The operator is one tenant; each host application is another. |
| `api_keys` | `id`, `tenant_id`, `name`, `prefix`, `hash`, `scopes text[]`, `last_used_at`, `revoked_at`. |
| `secrets` | `tenant_id`, `name`, `key_id`, `blob bytea`, `updated_at` (P8.4 D2). |
| `connections` | `tenant_id`, `name`, `role` (`source` or `destination`), `type`, `spec jsonb`, `account_id` nullable. |
| `integrations` | `tenant_id`, `name`, `provider`, `mode`, `client_id`, `client_secret` (secret reference), `scopes`, `redirect_uris` (P8.4 D6). |
| `jobs` | `tenant_id`, `name`, `owner` nullable (set for host syncs, P8.5 D3), `spec jsonb`, `spec_hash`, `enabled`, `next_run_at`, `failure_count`. |
| `accounts`, `account_events`, `leases` | The P6.7 tables plus `tenant_id`. P8.7 adds columns to `accounts`. |
| `checkpoints` | `tenant_id`, `job_name`, `collection`, `cursor jsonb`, `updated_at` (D4). |
| `runs`, `run_events` | D5. |
| `connect_tokens`, `connect_attempts` | P8.5 D1 and D2. |
| `webhook_deliveries` | P8.5 D5. |

Unique key on `(tenant_id, name)` for connections, integrations, jobs and secrets. Names follow the P1.1 identifier rule.

### D2 — The job spec stores references, not values

A stored job names its source and destination as connections (`source: { connection: drive_main, ... }`). A connection names its secrets (`{ secret: cosmos_key }`) or an account (`account: acct_...`). Resolution happens in the worker at run time, so rotating a secret needs no job change (P8.4 D4). The zod schema in `src/config.ts` validates the spec, extended to accept a `connection` reference in place of an inline `type` block.

### D3 — Tenancy is enforced in one place

Every repository function takes `tenantId` from the authenticated API key, never from a request body, and every query filters on it. The only cross-tenant read is the worker's job claim (P8.6 D1), which returns no secrets. A test seeds two tenants and calls every route as the second tenant with the first tenant's ids; each must return 404. No row-level security in v1 (README boundaries); the service connects as one role that owns the `orbit` schema.

### D4 — Checkpoints move to Postgres in service mode

P1.3 keeps one atomic JSON file per job. In service mode a task has no durable disk, so the checkpoint is a row, upserted in the same call that writes the file today and only after the destination acknowledged the batch (P1.3 D2 unchanged). `src/state.ts` gets a second implementation; file mode keeps the first. The per-job lock becomes a lease (P8.6 D2). Rejects, which are files today, become `run_events` rows with the row identity and reason, capped per run (P3.1 limits). `orbit reset` deletes the job's checkpoint row.

### D5 — Runs are recorded, and the record is the log

Each run inserts a `runs` row at start and updates it at the end with the P3.1 summary (counts, retries, duration, exit code, failure class). Each log line the run emits is also inserted into `run_events`, after the same redaction the stdout log applies. No retention in v1; add a sweep when the table size asks for it.

### D6 — Migrations are explicit and additive

`orbit migrate` applies pending steps, each in one transaction. The API and worker refuse to start if the schema is older than their build expects; a newer schema is accepted. Steps are additive, so the previous build keeps running during a rolling deploy. A deploy runs `orbit migrate` as a one-off ECS task before the services roll.
