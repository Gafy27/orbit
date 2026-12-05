# P8.1 Service database and tenancy

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: [P6.7](../phase-6/PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md) (vault schema, `orbit` schema, migrations by version), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) (checkpoint after ack).
Feeds: P8.2, P8.4, P8.5, P8.6.

## Design explained

The service has one database: a Postgres project on Supabase that belongs to Orbit alone (it is not the Cosmos or Rift database). Orbit uses it as a plain Postgres: no Supabase Auth, no PostgREST, no realtime. Every piece of state a task needs to resume lives there, so any ECS task can be killed and replaced. The schema is the `orbit` schema that `src/vault_pg.ts` already creates and versions; this phase adds steps 2 and up to its migration list.

## Decisions

### D1 — Resources are rows with a kind, a name and a versioned spec

| Table | Holds |
|---|---|
| `tenants` | `id`, `name`, `limits jsonb`, `created_at`. One tenant is the operator's own; each host application is a tenant. |
| `api_keys` | `id`, `tenant_id`, `name`, `prefix`, `hash` (SHA-256 of the key), `scopes text[]`, `last_used_at`, `revoked_at`. The key itself is shown once. |
| `secrets` | `tenant_id`, `name`, `key_id`, `blob bytea` (AES-GCM), `version`, `updated_at` (P8.4). |
| `connections` | `tenant_id`, `name`, `role` (`source` or `destination`), `type`, `spec jsonb`, `account_id` nullable, `version` (P8.4). |
| `jobs` | `tenant_id`, `name`, `spec jsonb` (the P1.1 job, with connection references), `spec_hash`, `version`, `enabled`, `labels jsonb`, `next_run_at`, `created_by`. |
| `job_versions` | Every applied spec, for diff and rollback; append only. |
| `accounts`, `account_events`, `leases` | The P6.7 tables, plus `tenant_id`. |
| `checkpoints` | `tenant_id`, `job_name`, `collection`, `cursor jsonb`, `updated_at` (D4). |
| `runs` | `id`, `tenant_id`, `job_name`, `job_version`, `trigger` (`schedule`, `manual`, `api`), `status`, `exit_code`, `counts jsonb`, `started_at`, `finished_at`, `worker` (D5). |
| `run_events` | `run_id`, `seq`, `at`, `event`, `data jsonb`: the JSON log lines of the run, redacted (D5). |
| `connect_tokens`, `connect_attempts` | P8.5. |

Unique key on `(tenant_id, name)` for connections, jobs and secrets. All names follow the P1.1 identifier rule.

### D2 — The job spec stores references, not values

A stored job names its source and destination as connections (`source: { connection: drive_main, ... }`), and a connection names its secrets (`secret:cosmos_key`) or an account (`account: acct_...`). Resolution happens in the worker at run time, so rotating a secret needs no job change (P8.4). The same zod schema as `src/config.ts` validates the spec, extended to allow a `connection` reference in place of an inline `type` block.

### D3 — Tenancy is enforced in one place

Every repository function takes a `tenantId` argument, taken from the authenticated API key and never from a request body, and every query filters on it. There is no function that lists across tenants except the worker's scheduler claim (P8.6), which does not return secrets. A test seeds two tenants and walks every API route as the second tenant against the first one's ids; each must return 404. Row-level security is not used in v1 (README boundaries); the service role connects as one role that owns the `orbit` schema only.

### D4 — Checkpoints move to Postgres in service mode

P1.3 keeps one atomic JSON file per job. In service mode a task has no durable disk, so the checkpoint is a row, upserted in the same call that today writes the file, and only after the destination acknowledged the batch (P1.3 D2 unchanged). The state interface in `src/state.ts` gets a second implementation behind it; file mode keeps the first. The per-job lock becomes a lease (P8.6 D2). Rejects, which are files today, are written as `run_events` rows with the row identity and the reason, capped per run (P3.1 limits apply). Resetting a job (`orbit reset`) deletes its checkpoint rows.

### D5 — Runs are recorded, and the record is the log

Each run inserts a `runs` row at start and updates it at the end with the summary line from P3.1 (counts, retries, duration, exit code, failure class). Each log line the run emits is also inserted into `run_events`, after the same redaction the stdout log applies. Retention: `run_events` older than 30 days are deleted by a worker task; `runs` are kept for 1 year (both configurable, Q6).

### D6 — Migrations are explicit

`orbit migrate` applies pending steps in one transaction each, and the `api` and `worker` roles refuse to start on a version other than the one the build expects (the P6.7 D6 rule). A deploy runs `orbit migrate` as a one-off ECS task before the services roll. Steps are additive in v1 so the previous build keeps working during the roll.

## Open points

- Whether `spec jsonb` should be validated by a database check (no; the service validates, a check would couple migrations to connector settings).
- Index plan for `run_events` (partition by month once volume needs it; not before).
