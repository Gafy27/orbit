# Phase 5 — Persistent service

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** `orbit serve` runs as a long-running Node process that starts every scheduled job on its own interval or cron expression, keeps one run at a time per job, resumes from the existing checkpoints after a crash or a reboot, and can be observed through logs and a small HTTP surface, while `orbit run` remains available for one-off and cron use.

**Status:** designing (2026-12-01). Architecture pass 1, **DRAFT**, not reviewed. Design only: no program siblings, no tickets (Gabriel, chat t442u, t443u, t445u). Next: Gabriel answers Q2 to Q7.

## Boundaries

- The job loop, the Cosmos client, and the per-job checkpoint and job lock are [Phase 1](../phase-1/README.md). Phase 5 reuses them and adds a process lock and a scheduler.
- Postgres, S3, mapping, and API sources are [Phase 2](../phase-2/README.md) and [Phase 4](../phase-4/README.md). Serve runs those jobs; it does not change how they read or write.
- Logs, dry-run, rejected rows, and `orbit run` as a one-shot command stay in [Phase 3](../phase-3/README.md). This phase supersedes the P3.1 D4 decision of no daemon, no loop, and no SIGTERM handling. The text of P3.1 is not edited; the amendment is listed in the [phase plan](../README.md).
- Not in this phase: DBOS, live config reload, OAuth token refresh (Q7, not designed), multi-host scheduling, a metrics server or UI.

| File | Role |
|------|------|
| `PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md` | **draft** (2026-12-01) P5.1 Serve process and scheduler — D1–D7, L1–L3; `orbit serve`, per-job interval or cron with an optional global default, manual jobs stay on `orbit run`, process lock plus the existing job lock, unchanged checkpoints, due-time rules and API floors as warnings. Q2–Q6 open |
| `PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md` | **draft** (2026-12-01) P5.2 Failure, backoff and shutdown — D1–D3, L1–L2; a failing job does not stop the process or the other jobs, exponential backoff without a crash loop, SIGTERM and SIGINT finish the current batch up to a deadline then abandon without moving the checkpoint. B-1 open |
| `PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md` | **draft** (2026-12-01) P5.3 Health, status and deployment — D1–D6, L1–L2; health, ready and status HTTP paths, JSON logs, restart required for config changes, Docker `unless-stopped` with Docker enabled at boot, a persistent volume, resume from the checkpoint; systemd, pm2 and a Windows service named as alternatives. Q7 open |
