# Phase 3 — Running it in production

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** an operator can schedule `orbit run`, tell from its exit code and last log line what happened, preview a job without writing, and find exactly which rows were rejected and why.

**Status:** designing (2026-11-27). Pass 2 (roast), **DRAFT**. Design only: no program siblings, no tickets (Gabriel, chat t418u). Next: Gabriel answers P3.1 Q1–Q3.

## Boundaries

- Exit codes (0 done, 1 run failed, 2 bad config, 3 already running), retries, the per-job JSON state file and the job lock are Phase 1. This phase adds no new state tables and no new commands; only `orbit run --dry-run`, one config knob (`max_rejects_per_run`) and a rejects file.
- Out of scope, each needing its own phase if ever wanted: loop/daemon mode, in-process parallel jobs, a metrics endpoint, replay tooling, hard-delete/CDC, multi-host state, Parquet, RDS IAM, DBOS, Cosmos auth beyond P1.2's `token`.

| File | Role |
|------|------|
| `PHASE3_P3.1_RUN_OPERATIONS.md` | **draft** (pass 2, 2026-11-27) P3.1 — D1–D4; logs + one summary line, `--dry-run` that only claims what it checks, rejected rows to a JSONL file with one `max_rejects_per_run` knob (default 0 = stop), scheduling by any external scheduler. Replaces pass-1 P3.1 and P3.2. |
