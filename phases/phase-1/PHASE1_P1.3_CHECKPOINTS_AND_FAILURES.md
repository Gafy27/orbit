# P1.3: Checkpoint and lock

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P1.1](PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P1.2](PHASE1_P1.2_COSMOS_SINK.md).

## Design explained

Each job has one small JSON file holding its cursor, and one lockfile while it runs. The cursor moves only after every request of a batch is acknowledged. If Orbit dies mid-batch, the next run re-reads and re-sends that batch; that is at-least-once delivery, and because P1.2 only accepts replay-safe tables, a re-send changes nothing. That is the whole recovery story — there is no separate crash, schema-drift or `outcome_unknown` machinery.

## Decisions

### D1 — State: one JSON file per job



`<state_dir>/<job>.json` = `{ "cursor": <opaque>, "updated_at": "..." }`. `state_dir` defaults to `.orbit/` (`ORBIT_STATE_DIR` overrides). Written atomically: write a temp file, `fsync`, `rename`. `cursor` is whatever the source returns: `{ w, k }` for Postgres ([P2.1](../phase-2/PHASE2_P2.1_POSTGRES_SOURCE.md)), and for S3 the completed `{ key: etag }` map plus the current `{ key, etag, records }` ([P2.2](../phase-2/PHASE2_P2.2_S3_SOURCE.md)). Nothing else is stored: no SQLite, no run history (the summary log line is the history), no row data, no secrets.

### D2 — Checkpoint after ack

After the last request of a batch succeeds, write `cursorAfter`. A failed run leaves the cursor at the last fully acknowledged batch. `orbit reset JOB --yes` deletes the file.

### D3 — Lock: one lockfile per job

`<state_dir>/<job>.lock` is created with exclusive create (`wx`) holding `{ pid, host, started_at }` and removed on exit. If it exists: same host and that pid is dead → take it over; otherwise exit 3. One host (or one container) per job is the supported setup; running the same job on several hosts is out of scope for v1.

## Invariants

- **L1.** The stored cursor never points past a row Cosmos has not acknowledged.
- **L2.** On one host, at most one run of a job at a time.

## Acceptance

- Kill the process mid-batch: the next run re-sends that batch and the table ends identical to an uninterrupted run.
- Two `orbit run` of one job started together: one runs, the other exits 3. A lockfile left by a killed process is taken over.
- `orbit reset` then `orbit run` on an upsert table leaves the row count unchanged.

## Open questions

- **Q1.** If Orbit must run on ECS without a persistent volume, the JSON file needs a home: an S3 object, or a one-row-per-job Postgres table? (Not needed for v1 on one host.)

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D6, L1–L2 | First pass. | Checkpoint per chunk. | — (Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D3, L1–L2 | Roast: SQLite with four tables (WAL, `runs`, `locks`, `s3_objects`) → one JSON file per job; heartbeat lock with racy 2-minute takeover → pid lockfile; "effectively-once" claim replaced by an honest at-least-once on replay-safe tables; `stale_schema` / `outcome_unknown` / "describe changed since last run" recovery rules deleted (P1.2 fails the run, next run resumes); `state show` and run-history trimming question cut. | Keeping SQLite for the S3 manifest (that is P2.2's problem; Phase 1 stores one cursor). | — (Gabriel, chat t423u) |
