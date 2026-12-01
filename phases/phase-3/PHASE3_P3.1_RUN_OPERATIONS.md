# P3.1: Run operations — logs, dry-run, rejected rows, scheduling

Status: **DRAFT** (pass 2, 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [Phase 1](../phase-1/README.md) (runner, sink, exit codes, state file), [Phase 2](../phase-2/README.md) (sources, mapper rejections).

## Design explained

Orbit is a batch CLI that something else starts. Operating it needs four things and no more: a log that says what each run did, a way to preview a job without writing, a record of which rows were rejected and why, and a one-line answer to "how do I schedule this". There is no daemon, no metrics server, no dead-letter database and no replay command.

## Decisions

### D1 — Logs: JSON lines, one summary at the end

- Plain structured JSON lines to stdout (no logger library, P1.1 D4): one line per batch, one per retry, and a final `summary` line per job with `job`, `run_id`, `exit_code`, `rows_read`, `rows_sent`, `rows_key_exists`, `rows_rejected`, `retries`, `duration_ms`, and for Postgres `lag_seconds` (now − last watermark).
- The summary line is the run history; there is no `runs` table or other state beyond P1.3's per-job JSON file.
- Redaction and "no row bodies above `debug`" follow P1.1 D3. [pass 2]

### D2 — `orbit run JOB --dry-run`

- Same code path as `orbit run` with a sink that does not POST: reads the first batch after the checkpoint, maps it, chunks it, and prints chunk counts, bytes, key signatures and local rejections.
- No checkpoint change, no lock, no rejects file.
- It states what it cannot prove: Cosmos may still reject rows (constraints, keys, server-side validation). It is a mapping preview, not a write test. [pass 2]

### D3 — Rejected rows: a file and one knob

- A rejected row (P2.3 local rejection, P1.2 `no` / `not_as_sent` other than `stale_schema`, or a non-retryable lake per-row status) is appended to `.orbit/rejects/<job>/<run_id>.jsonl` as `{ source_ref, reason, cosmos_code, hint }`. No row body, so the file never becomes a second copy of the data.
- `max_rejects_per_run` per job, default **0**: the first reject stops the run with exit 1 and the checkpoint stays before that batch (Phase 1 behaviour). With N > 0, up to N rejects are recorded and skipped, the checkpoint moves, and the run still ends with exit 1 (reason `rejects` in the summary line) so it is never silent. Past N the run stops with exit 1 and the current batch's checkpoint does not move.
- Fixing a rejected row means fixing the source: a Postgres update bumps the watermark and the row re-syncs; a fixed S3 object has a new ETag and is re-read. `orbit reset JOB --yes` is the blunt fallback. [pass 2]

### D4 — Scheduling: any external scheduler, run-once only

- `orbit run` drains its jobs and exits. Cron, a systemd timer, an ECS scheduled task or a Kubernetes CronJob start it; an always-on container uses `while true; do orbit run; sleep 60; done`.
- Several jobs in one invocation run in sequence; a failed job does not stop the next. The process exits with the first non-zero job code and every job's code is in its summary line. Run one job per scheduler entry when jobs need separate alerting or parallelism.
- Overlapping starts hit the job lock and exit 3 (P1.1 D5, P1.3 D3). [pass 2]

## Acceptance

- A batch where Cosmos rejects 3 rows as `no`, `max_rejects_per_run: 0`: exit 1, checkpoint unchanged, 3 lines in the rejects file. With `max_rejects_per_run: 10`: the rest sent, checkpoint moved, exit 1 with reason `rejects`.
- `orbit run --dry-run` changes nothing in Cosmos, the state file or the rejects folder.
- Cron every minute with a 3-minute job: overlapping starts exit 3, data ends correct.
- No `info` log line contains a secret or a row body.

## Open questions

- **Q1.** Where does the first deployment run (ECS scheduled task, a VM with cron, a dev box)? Decides the one scheduler example worth writing down.
- **Q2.** Which first real jobs (tables / prefixes → Cosmos org and tables)? They become the acceptance data.
- **Q3.** Should a lock-held start (exit 3) be treated as non-alerting by the scheduler, or should Orbit exit 0 on a held lock?

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | P3.1 D1–D5, P3.2 D1–D4, L1–L6 | First pass (two subphases). | — | — |
| 2 | 2026-11-27 | draft | D1–D4 | Roast: merged P3.1 + P3.2 into one subphase. | Prometheus `--metrics-port` (a short-lived CLI is never scraped); `dead_letters` table + `orbit dlq list/export/replay` (replaying a stored body can overwrite newer data on upsert tables; fix the source instead); `max_rejected_per_run` default 1,000 with auto-advance (silently skipped data by default); separate `orbit dry-run` command and its "validates against `/describe`" claim; `--loop`, jitter, backoff, SIGTERM handling (duplicates the scheduler); `max_parallel_jobs` and tags; systemd/ECS/Docker recipes; extension-seam table and DBOS step mapping (the only seam is P1.1 D1 `Source`; Gabriel said no DBOS); L1–L6 roadmap. | — (open; requested by Gabriel, chat t423u) |
