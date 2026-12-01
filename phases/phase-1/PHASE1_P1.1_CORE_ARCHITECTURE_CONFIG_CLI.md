# P1.1: Core loop, config and CLI

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: nothing. Feeds P1.2, P1.3 and Phase 2.

## Design explained

Orbit is one small Node CLI. `orbit run orders` loads the job from `orbit.config.yaml`, takes the job's lockfile, loads its checkpoint, and loops: read the next batch after the checkpoint, map it, POST it to Cosmos (P1.2), save the batch's end cursor (P1.3). When the source is empty it prints one summary line and exits. One batch at a time, one request at a time. No daemon, no plugins, no UI.

## Decisions

### D1 — One interface, plain modules

Only the source is an interface, because only the source has two implementations (Postgres, S3):

```text
Source.batches(after: Cursor | null): AsyncIterable<{ rows, cursorAfter }>
```

`cursorAfter` is opaque JSON the runner stores as-is. Mapping (P2.3), the Cosmos client (P1.2) and the state file (P1.3) are plain functions, not interfaces. Tests use an in-memory source and a fake HTTP server (or an injected `fetch`). No orchestrator (DBOS or otherwise) in v1; the loop is a dozen lines, so nothing is built in advance for one.

### D2 — `orbit.config.yaml`, validated with `zod`

One file, a list of jobs. Each job: `name`, `source` (`type: postgres | s3` plus its fields), `target` (`base_url`, `org`, `table`, optional `token_env`), optional `mapping`, `batch_size` (default 1000). Unknown keys are errors. `ORBIT_CONFIG` overrides the path.

```yaml
jobs:
  - name: orders
    source: { type: postgres, dsn_env: SOURCE_DATABASE_URL, table: public.orders,
              watermark: updated_at, key: [id] }
    target: { base_url: http://127.0.0.1:8080, org: acme, table: orders }
```

### D3 — Secrets only from the environment

The schema has no field that can hold a secret: only `*_env` names. AWS uses the default SDK credential chain. Secrets are never logged. Local `.env` files use Node's own `node --env-file`; Orbit adds nothing for it.

### D4 — Stack

Node 20+, TypeScript strict, ESM, built-in `fetch`. Runtime deps: `zod`, `yaml`, plus the source drivers (`pg`, `@aws-sdk/client-s3`). No SQLite, no logger library: logs are JSON lines on stdout.

### D5 — Commands and exit codes

| Command | Does |
|---------|------|
| `orbit run [JOB...]` | Runs the jobs (default: all) once, until each source is drained. |
| `orbit check [JOB...]` | Opens the source, calls `/describe`, prints `kind`, `write_mode`, `key`, `schema_revision`, and whether the job is supported (P1.2 D1). Writes nothing. |
| `orbit reset JOB --yes` | Deletes the job's state file so the next run re-sends everything. |

`orbit run --dry-run` is added in [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).

| Exit | Meaning |
|------|---------|
| 0 | Done. |
| 1 | Run failed (source, Cosmos, rejected rows, retries exhausted). The last log line says which and at what cursor. |
| 2 | Bad config or missing env var; nothing was contacted. |
| 3 | Job already running (lockfile held); nothing was done. |

Scripts need "fix the config", "something broke", and "overlap, ignore" — the log line carries the rest.

## Acceptance

- `orbit check` on a valid job exits 0, prints the describe summary, writes nothing.
- A config with an unknown key or a missing env var exits 2 before any connection.
- In-memory source of 10,000 rows + fake Cosmos: `orbit run` sends 10,000 rows and stores the last cursor.
- A second `orbit run` of the same job while the first runs exits 3.

## Open questions

- **Q1.** YAML (proposed) or a typed `orbit.config.ts`? And: plain npm CLI (proposed) or also a container image?

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D6 | First pass. | D1: DBOS as the core. | — (Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D5 | Roast: four interfaces → one (`Source`); seven exit codes → four; `describe`/`state show` commands, global `--json`, `--env-file`, literal-DSN sniffing, `pino`, `better-sqlite3` cut; Q2/Q3 merged into Q1. | Keeping `Mapper`/`Sink`/`CheckpointStore` interfaces "for DBOS later" (one implementation each; YAGNI). | — (Gabriel, chat t423u) |
