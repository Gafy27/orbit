# Phase 1 — Core sync loop and Cosmos client

Specs sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** `orbit run JOB` sends a source's batches into a Cosmos table within its limits, retries per the API's `retryable` contract, and after a crash resumes from the last acknowledged batch without creating duplicates.

**Status:** designing (2026-11-27). Pass 2 (roasted), **DRAFT**. Design only: no program siblings, no tickets (Gabriel, chat t418u, t423u). Next: Gabriel answers P1.1 Q1, P1.2 Q1, P1.3 Q1.

## Boundaries

- Reading Postgres and S3 is [Phase 2](../phase-2/README.md). Phase 1 defines `Source` and tests with an in-memory source.
- Mapping hands P1.2 rows grouped by exact field set, never padded; how is [P2.3](../phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md).
- Logs, `--dry-run`, rejected rows and scheduling are [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).
- Orbit never creates or alters a Cosmos table.

| File | Role |
|------|------|
| `PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md` | **draft** (pass 2) — one `Source` interface and a plain loop, YAML + `zod`, env-only secrets, `run`/`check`/`reset`, exit codes 0–3. Q1 open. |
| `PHASE1_P1.2_COSMOS_SINK.md` | **draft** (pass 2) — `/describe` once, replay-safe tables only, one request set per field-set group, sequential, by rows/bytes, `Prefer`/`on_conflict` for upsert, lake per-row status, retry by `retryable`. Q1 open. |
| `PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md` | **draft** (pass 2) — one atomic JSON state file per job (cursor incl. S3 ETag map), written after ack, pid lockfile. Q1 open. |
