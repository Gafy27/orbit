# P5.1 Serve process and in-process scheduler

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q2 to Q6 open.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P4.3](../phase-4/PHASE4_P4.3_FIRECRAWL_CONNECTOR.md), [P4.4](../phase-4/PHASE4_P4.4_NOTION_CONNECTOR.md). Sources in [Phase 2](../phase-2/README.md) and [Phase 4](../phase-4/README.md) run as jobs under this process.

## Design explained

Orbit gains a long-running command, `orbit serve`. One Node process stays up, reads the same job list as `orbit run`, and starts each scheduled job when it is due. A job is scheduled when it names an interval or a cron expression, or when it inherits a global default. A job with no schedule is manual: only `orbit run` starts it. The run itself is the same loop already designed: read a batch, post it to Cosmos, write the checkpoint after acknowledgement. When a job finishes or fails, the process does not exit. It waits until that job is due again. [pass 1]

Take a config with a Postgres job on a five-minute interval, a Notion job at 15 minutes past every hour, and an S3 job with no schedule. Serve starts, takes a process lock, and treats the first two as scheduled. The S3 job is left alone until someone runs `orbit run`. After downtime, each scheduled job is due once as soon as serve is ready, then follows its interval or clock. If a job is still running when it is next due, that tick is skipped. An operator can still run `orbit run` for a one-off; if serve already holds that job's lock, the one-off exits 3 and serve continues. [pass 1]

This reverses the roast decision in [P3.1 D4](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md) that Orbit would not be a daemon and would not loop. The text of P3.1 is not edited; the amendment is listed in the [phase plan](../README.md). `orbit run` stays. There is no DBOS and no new checkpoint format. [pass 1]

## Context and scope

Phase 1 already defines the job loop, exit codes, and the per-job lock and state file. Phase 3 defines logs, dry-run, rejected rows, and run-once scheduling. This unit owns the process, how a job gets a schedule, when it is due, and how the existing lock is used while the process is long-lived. Failure backoff and SIGTERM are [P5.2](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md). Health, status, reload, and how the process comes back after a reboot are [P5.3](PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md).

## Goals and non-goals

**Goals**

- **G1 —** One process runs every scheduled job on that job's own interval or cron expression, in process, without an external scheduler. [pass 1]
- **G2 —** A job never has two runs at once, whether started by serve, by `orbit run`, or by both. [pass 1]
- **G3 —** `orbit run`, `orbit check`, `orbit reset` and `--dry-run` keep their current meaning, including for jobs that have no schedule. [pass 1]

**Non-goals**

- A workflow engine, a queue, or DBOS.
- Running the same job on several hosts. P1.3 already leaves that out of scope.
- Changing when a checkpoint is written, or the shape of the state file.
- A global cap on how many jobs may run at once, until Q2 is answered.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Serve process | Process lock, command lifecycle, which jobs are scheduled after startup | `orbit serve` stays up until it is asked to stop | Config from P1.1 |
| Scheduler | The schedule of each job, when it is due, and that a due tick is skipped if the job is already running | Each scheduled job runs on its own cadence, independently of the others | Serve process |
| Job run | One execution of the existing loop, including the per-job lock | Same batches, checkpoints and summary line as `orbit run` | P1.1, P1.3, P3.1 |
| `orbit run` | A single drain-and-exit invocation, including manual jobs | Unchanged, including exit 3 on a held job lock | P1.1 D5, P1.3 D3 |

## Decisions and rationale

### D1 — `orbit serve` is the long-running command

`orbit serve` loads the config once at start, takes the process lock in D3, and stays in the foreground until a shutdown from [P5.2](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md). It is the only command that loops. It considers every job in the file, or a named subset if the operator passes job names, the same way `orbit run` does. Named jobs that are manual are skipped with one log line and are not an error. A bad config or a missing environment variable exits 2 before the lock is taken, as in P1.1 D5. A successful shutdown exits 0. A failure to start, such as a held process lock or a state directory that cannot be written, exits 3 or 1 as in D3. [pass 1]

`orbit run` remains the one-shot command. Cron on the host, a systemd timer, and a one-off from a laptop still use it. Serve does not replace those paths and does not add a `--loop` flag to `orbit run`. [pass 1]

### D2 — A job is scheduled by an interval or a cron expression

The config may set a global default interval or a global default schedule, not both. Each job may set its own `interval` (a duration) or `schedule` (a five-field cron expression: minute, hour, day of month, month, day of week), not both. The job's own value wins over the default. A job may also be marked manual, which opts it out of the default. [pass 1]

A job is scheduled if it has an interval or a cron expression after that resolution. A job with neither, and no default, or a job marked manual, is manual-only: `orbit run` still runs it, and serve never starts it. Serve starting with only manual jobs is allowed; the process stays up and waits. Two schedule fields on one job, or both global defaults set, is a config error, exit 2. An invalid duration or an invalid cron expression is the same error. `orbit run` and `orbit check` ignore schedule fields. [pass 1]

### D3 — A process lock, and the existing job lock during each run

Serve takes one process lock at `<state_dir>/serve.lock`, in the same form as a job lock: exclusive create, holding the process id, host and start time, with takeover if that process is dead on the same host. If another live serve holds the lock, the new process exits 3 and does nothing. The lock is released on a clean shutdown. [pass 1]

Each job run still takes and releases that job's lock from [P1.3 D3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md). Serve does not replace the job lock and does not hold it for the life of the process. If `orbit run` already holds the job lock, serve skips that tick, logs that the job was locked, and does not treat it as a failure. If serve holds the lock, `orbit run` exits 3 as it does today. After a crash, the usual dead-pid takeover applies to both locks. [pass 1]

### D4 — Jobs run independently, on the same event loop

Each scheduled job has its own timer and its own run. One job's success or failure does not start or stop another. Due jobs may run at the same time in the one process. The existing loop still handles one batch and one Cosmos request at a time inside a job. Gate Q2 asks whether a cap on concurrent jobs is needed. Until that is answered, there is no cap. Connectors that already pace themselves, such as the shared API client in [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md), keep doing so. [pass 1]

### D5 — Checkpoints are unchanged

Serve writes no new state store. The only durable cursor is the per-job JSON file from P1.3, written after a batch is acknowledged, and left alone when a run fails or is abandoned. After a process crash or a machine reboot, the next run of each job loads that file and continues. Watermarks, upsert, and at-least-once delivery stay as they are. [pass 1]

### D6 — When a scheduled job is due

Cron expressions are read in a single timezone set for the whole config, default UTC. Intervals are durations and do not depend on a timezone. Gate Q5 asks whether the timezone should be required or taken from the host instead. [pass 1]

For an interval job, the next run is due at the end of the last attempt plus the interval. A long run therefore delays the next start, rather than lining up on a fixed clock. For a cron job, the next run is due at the next matching clock time after the last attempt ended. Gate Q4 asks whether intervals should use fixed ticks from the last start instead. [pass 1]

If a job is still running, or its job lock is held, when it is next due, that tick is skipped and logged, not queued. Missed ticks are never paid back as a burst of runs. After downtime, on serve start, each scheduled job is due once as soon as serve is ready, then follows the rule above. Gate Q3 asks whether serve should instead wait for the next future tick. The first due jobs after start are spread by a random jitter of up to 30 seconds, so they do not all hit Cosmos at once. Cron ticks after that stay on the clock, without jitter. [pass 1]

Failure backoff in [P5.2](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md) can push a next attempt later than this schedule. A successful run clears that delay. [pass 1]

### D7 — Lower bounds are warnings, not errors

A very short cadence can burn Firecrawl credits or sit on Notion's request budget. `orbit check` and `orbit serve` at start compare each scheduled job to the floors below and print one warning per job that is under them. They do not fail the start, and they do not change the schedule. Gate Q6 asks whether a floor should be an error instead. [pass 1]

| Source | Floor | Why |
|--------|-------|-----|
| Notion | 1 minute | The query endpoint is limited to about three requests per second, and a body fetch is one request per page ([P4.4 D5](../phase-4/PHASE4_P4.4_NOTION_CONNECTOR.md)). |
| Firecrawl crawl | 15 minutes | Each run can spend up to the job's page limit in credits, and there is no incremental filter ([P4.3 D4](../phase-4/PHASE4_P4.3_FIRECRAWL_CONNECTOR.md)). |
| Firecrawl scrape or map | 5 minutes | Each scrape costs at least one credit per URL; a map costs one credit per call. |
| Postgres or S3 | none beyond a one-second floor on every interval, to avoid a busy loop | Those sources do not bill per run. |

A cron expression whose consecutive ticks can be closer than the floor, such as every minute on a Notion job, gets the same warning. [pass 1]

## Invariants

- **L1 —** On one host and one state directory, at most one `orbit serve` process is live. [pass 1]
- **L2 —** A job has at most one run in progress, across serve and `orbit run`. [pass 1]
- **L3 —** Serve never starts a manual job. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q2 | Due jobs may run at the same time with no cap (proposed), or a process-wide cap | Owner has not picked | D4 | Owner gate: A no cap, isolation stays simple; B a cap, slower when many jobs are due, safer for a shared API budget |
| Q3 | After downtime, run each scheduled job once on start (proposed), or skip until the next future tick | Owner asked which, and a missed tick cannot be computed from the P1.3 file alone (it has no last-start time) | D6 | Owner gate: A run once, data moves again after a reboot without waiting a full interval; B skip, a reboot near a cron tick can wait almost a full period |
| Q4 | An interval is measured from the end of the last attempt (proposed), or from fixed ticks at last start plus the interval | Owner asked which | D6 | Owner gate: A from the end, a long run cannot be followed immediately by another; B fixed ticks, the cadence stays on a regular clock and long runs skip ticks |
| Q5 | Cron timezone is a global config field defaulting to UTC (proposed), a required field, or the host's local zone | Owner has not picked | D6 | Owner gate: A default UTC, unambiguous across hosts, can be set to America/Buenos_Aires; B required, no silent default; C host local, implicit and host-dependent |
| Q6 | A schedule under the floor in D7 is a warning (proposed), a start error, or not checked | Owner has not picked | D7 | Owner gate: A warn only, an operator can still run a tight cadence on purpose; B fail serve and check, safer for credits; C no check |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D7, L1–L3, Q2–Q6 | First pass: `orbit serve`, per-job interval or cron with an optional global default and manual jobs, process lock plus reused job lock, unchanged checkpoints, due-time rules, API floors as warnings | D1: a `--loop` flag on `orbit run`, which would mix one-shot and service in one command. D1: an external supervisor running `orbit run` in a shell loop, which Gabriel rejected by asking for a persistent Node server (t442u). D2: interval only, withdrawn after t445u asked how periodicity is configured. D3: holding the job lock for the life of serve, which would block a deliberate one-off `orbit run`. D5: a second state store for last-start times, which would fork P1.3. D6: paying back missed ticks as a burst. D6: jitter on later cron ticks, which would move them off the clock | owner, t442u (persistent Node server), t445u (interval or cron, default, manual jobs); D1–D7 proposed by designer, not reviewed; Q2–Q6 open |
