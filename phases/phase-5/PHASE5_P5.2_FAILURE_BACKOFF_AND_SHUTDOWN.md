# P5.2 Failure isolation, backoff, and graceful shutdown

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Blocker B-1 open.
Depends on: [P5.1](PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).
Research: [Node process signals](indexing/NODE_PROCESS_SIGNALS.md).

## Design explained

A failed job must not take the serve process down, and a tight failure must not become a tight retry loop. Each job's run is isolated: an error ends that run, is logged with the same classes as `orbit run`, and delays the next attempt of that job only. The other jobs keep their schedules. [pass 1]

Take a Notion job whose token is wrong. The first run fails with class `auth` and exit 1 in its summary line. Serve stays up. The next attempt of that job waits a backoff that starts at 30 seconds and doubles, up to 15 minutes, and is never shorter than the job's own interval. After someone fixes the token and a run succeeds, the backoff is cleared. A Postgres job due in the meantime still runs. [pass 1]

When the process is asked to stop, it finishes the current batch of each in-flight job if it can, writes the checkpoint only after acknowledgement, and exits. If the shutdown deadline arrives first, it abandons the batch, leaves the cursor where it was, and exits. The next start, including after a crash or a reboot, resumes from that checkpoint. [pass 1]

## Context and scope

[P5.1](PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md) decides when a job is due and that jobs run independently. This unit owns what happens when a run fails, and what happens when the process must stop. The HTTP readiness change during shutdown is used by [P5.3](PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md). Docker's stop timeout, which must outlast the deadline here, is set in P5.3 D5.

## Goals and non-goals

**Goals**

- **G1 —** A failing job never stops another job and never exits the serve process. [pass 1]
- **G2 —** A job that fails does not retry in a tight loop. [pass 1]
- **G3 —** A shutdown never writes a cursor past a row Cosmos has not acknowledged. [pass 1]

**Non-goals**

- Multi-host failover. P1.3 already leaves that out of scope.
- Automatic repair of the cause of a failure, such as refreshing an OAuth token. That question is stated in [P5.3](PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) and is not designed here.
- Changing the checkpoint rule in P1.3.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Job isolation | Catching a failed run and turning it into a backoff, not a process exit | Other jobs keep running; one summary line per failed run | Scheduler in P5.1 |
| Backoff | The delay until a failed job may run again | The next attempt is later than the schedule alone would allow | P5.1 D6 |
| Shutdown | Signal listeners, the deadline, finish or abandon of in-flight batches | Process exits 0; locks released; checkpoint only after ack | P1.3 L1, Node signal behaviour |

## Decisions and rationale

### D1 — A job failure stays in that job

A run that would exit 1 under `orbit run` ends the same way inside serve: one summary line, the same failure class, the checkpoint left at the last acknowledged batch, the job lock released. The process does not exit. Other jobs are not cancelled or delayed. A tick skipped because the job lock is held is not a failure and does not start a backoff. [pass 1]

If the serve process itself hits an unexpected error outside a job run, it logs the error and exits 1, so a supervisor or Docker can start it again. Job errors are not unexpected in that sense: the run loop catches them. [pass 1]

### D2 — Backoff after failure, reset after success

After a failed run, the next attempt of that job is delayed by a backoff as well as by the schedule in P5.1 D6. The delay starts at 30 seconds and doubles after each consecutive failure, up to 15 minutes. The next attempt is due at the later of the usual schedule and the end of the last attempt plus this delay. A successful run, including a run that sent no new rows, clears the delay. Backoff lives in memory and is lost on process restart, which is safe: P5.1 D6 already due the job once on start, and a still-failing job will back off again. [pass 1]

The 30 second start and the 15 minute cap are proposed values to revisit once a live serve exists. [pass 1]

### D3 — SIGTERM and SIGINT finish the current batch, then stop

Serve listens for SIGTERM and SIGINT. Installing the listener removes Node's default exit, so the listener must exit the process itself (see the [signal note](indexing/NODE_PROCESS_SIGNALS.md)). SIGKILL cannot be caught. The same path runs for both signals. [pass 1]

On the signal, serve enters shutdown: it stops starting new runs, asks the status server in P5.3 to start failing readiness, and lets each in-flight job finish the batch it is in. Finishing means sending every remaining request of that batch, writing the checkpoint after acknowledgement, releasing the job lock, and writing the summary line. It does not start the next batch. When every in-flight job has finished, or when the shutdown deadline is reached, serve releases the process lock and exits 0. [pass 1]

The deadline defaults to 45 seconds. If it is reached mid-batch, the job is abandoned: no further Cosmos request is started, an in-flight request is left to finish or fail on its own without a new checkpoint, the job lock is released, and the cursor stays at the last acknowledged batch. The next start re-sends that batch, which is safe on every supported table. [pass 1]

Windows does not support SIGTERM. A Windows service stop needs a different hook, which is named as an alternative in P5.3 and is not designed here (B-1). [pass 1]

## Invariants

- **L1 —** A failed job never exits the serve process and never cancels another job's run. [pass 1]
- **L2 —** A shutdown, like a crash, never writes a cursor past a row Cosmos has not acknowledged. This is [P1.3 L1](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) applied to a controlled stop. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-1 | How a Windows service stop is delivered to a Node process, since SIGTERM is not supported on Windows | Node process docs, Signal events; no Windows probe | D3 on Windows; P5.3's Windows service alternative | A documented Windows stop hook, or leave Windows as an operator-provided wrapper |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D3, L1–L2, B-1 | First pass: isolate job failures, backoff without a crash loop, finish-or-abandon shutdown on SIGTERM and SIGINT | D1: exiting serve when any job fails, which would stop healthy jobs and fight a restart policy. D2: retrying a failed job immediately, which crash-loops a broken credential. D3: abandoning every batch at once on the first signal, which throws away a request already in flight. D3: waiting forever for a batch, which would miss Docker's SIGKILL | owner, t442u (continuous process); D1–D3 proposed by designer, not reviewed |
