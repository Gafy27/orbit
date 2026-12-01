# Phase 2 — Source connectors (Postgres and S3)

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** the same job can read a Postgres table or view by keyset, or the JSONL/CSV files under an S3 prefix, with credentials from the environment, and later runs send only new or changed data.

**Status:** designing (2026-11-27). Pass 2 (roasted), **DRAFT**. Design only: no program siblings, no tickets. Next: Gabriel answers P2.1 Q1 (trustworthy `updated_at`?) and P2.2 Q1 (Parquet needed?).

## Boundaries

- Runner loop, checkpoint store and Cosmos sink are [Phase 1](../phase-1/README.md). Sources only implement `Source.batches(after)` and own their cursor format.
- Not in v1: deletes/CDC, custom SQL, RDS IAM, Parquet. Rejected rows are [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).

| File | Role |
|------|------|
| `PHASE2_P2.1_POSTGRES_SOURCE.md` | **draft** (pass 2) P2.1 — D1–D4; keyset on `(watermark, key)` with a DB-text cursor and one cutoff per run, full mode, DSN passed to `pg` as-is. Q1 open. |
| `PHASE2_P2.2_S3_SOURCE.md` | **draft** (pass 2) P2.2 — D1–D4; list prefix, completed `{ key: etag }` map in the job's JSON state file, JSONL/CSV (gzip), record-count resume with `IfMatch`. Q1 open. |
| `PHASE2_P2.3_SCHEMA_MAPPING.md` | **draft** (pass 2) P2.3 — D1–D4; rename + drop unknown, lossless Postgres values, CSV typed by `/describe`, no padding (emits field-set groups), local key check. |
