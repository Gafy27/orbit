# P6.5 Checkpoint ordering, crash safety, and run modes

Status: draft (architecture pass 2, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q11 open.
Depends on: [P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md), [P6.3](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md), [P6.4](PHASE6_P6.4_RIFT_SINK.md), [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P5.1](../phase-5/PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md), [P5.2](../phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md).
Research: [Rift write and commit model](indexing/RIFT_WRITE_AND_COMMIT_MODEL.md), [Drive changes note](indexing/DRIVE_CHANGES_VS_MODIFIED_TIME.md).

## Design explained

A Drive batch crosses two systems, Drive on the way in and Rift on the way out, and Orbit's own state file sits beside them. A crash can land between any two steps. This unit fixes the order of the steps so that every crash leaves the next run able to repeat work safely, and says how the whole thing behaves under `orbit run` and under `orbit serve`. [pass 1]

Take a batch of 40 files. Orbit has read the changes, spooled the bytes, staged the files on the Rift branch and made the commit. The power fails before the cursor is saved. On restart the saved cursor is still the old one. Orbit reads the same changes again, finds that every file already matches what is on the branch, stages nothing, makes no commit, says "safe", and saves the cursor. Nothing was duplicated, nothing was lost. [pass 1]

## Context and scope

[P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) already fixes "checkpoint after acknowledgement". [P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md) D4 says what acknowledgement means for Rift. This unit lists the steps and the crash points, adds one cheap shortcut, and ties in the Phase 5 schedule, floors and shutdown rules.

## Goals and non-goals

**Goals**

- **G1 —** The Drive cursor is saved only after the Rift commit for that batch has succeeded. [pass 1]
- **G2 —** A crash between any two steps is safe: the next run repeats work and ends in the same state. [pass 1]
- **G3 —** The same job works under `orbit run` and `orbit serve` with no change to either. [pass 1]

**Non-goals**

- Exactly-once delivery. The guarantee stays at-least-once with idempotent writes (P1.3).
- A transaction across Drive, Rift and the state file.
- Running one job on several hosts (P1.3 D3).

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Runner | The order of the six steps below | The cursor moves only after step 4 | P1.3 D2 |
| State file | Cursor, scope map and file map, written together | One atomic write per batch | P1.3 D1 |
| Rift sink | Stage and commit | Returns safe or fails | P6.4 |
| Scheduler | When a drain starts | Interval or cron per job | P5.1 |

## Decisions and rationale

### D1 — Six steps, in this order

1. Read the next batch from Drive: changes, scope decisions, and the list of upserts and removals.
2. Spool the bytes of every upsert that needs them to temporary files, after the unchanged test of P6.3 D5.
3. Stage the operations on the Rift branch: puts and removals, each conditional and repeatable.
4. Commit once, with the cursor after the batch in the message, or confirm that nothing was staged.
5. Save the state file with the new cursor, scope map and file map, in one atomic write (P1.3 D1).
6. Delete the batch's temporary files.

The state file is written at step 5 and nowhere earlier. The cursor, the scope map and the file map are written in the same file write, so they never disagree. [pass 1]

### D2 — Every crash point, and what the next run does

| Crash happens | State after | Next run |
|---------------|-------------|----------|
| During step 1 or 2 | Cursor old; Rift unchanged; temporary files left | Removes leftover temporary files, reads the same batch again |
| During step 3, some files staged | Cursor old; some changes staged and uncommitted on the branch | Reads the same batch again; staged files match and are skipped by the identical-content tests; the rest are staged |
| After step 3, before the commit | Cursor old; all changes staged, uncommitted | Same as above; the commit then includes them |
| During the commit call | Cursor old; the commit either happened or did not | If it happened, the files match and nothing stages, so there is no second commit; if it did not, step 3 and step 4 complete |
| After step 4, before step 5 | Cursor old; commit exists | The shortcut in D3 applies, or the identical-content tests make the batch a no-op; the cursor is then saved |
| During step 5 | The old state file, or the new one, never a mix (rename is atomic, P1.3 D1) | Old: as the row above. New: continues |
| After step 5, before step 6 | Cursor new; temporary files left | Removes leftover temporary files and continues |

No row needs a person. No row can leave the cursor ahead of Rift. [pass 1]

### D3 — A shortcut: the commit already exists

Before step 2, the sink reads the branch's recent log and finds the latest commit that carries this job's name. If the cursor in that commit equals the cursor this batch would end at, the batch was already committed. Orbit then skips steps 2 to 4, saves the state, and moves on. This saves repeating downloads after a crash. It is only an optimisation: without it, D2 still holds, because the identical-content tests make the replay a no-op. The log read is bounded to a small number of recent commits, and a cursor that is not found simply means the normal path. [pass 1]

### D4 — Staged changes found on the branch at the start

A branch can hold uncommitted changes left by a crashed run. The sink lists them at the start of a run and writes a warning with the count. It does not discard them, because it cannot tell them from a half-finished batch. They are committed with the next real commit. This is safe for content, because the next batch repeats the same files and overwrites them with the current Drive state. It can leave one trace: a file that was staged and then deleted in Drive before the replay stays on the branch under `keep`, as any removed file does. The branch is Orbit's alone (P6.4 D2), so the leftovers are Orbit's. Gate Q11 asks whether a leftover should stop the run instead. [pass 1]

### D5 — `orbit run` and `orbit serve`

`orbit run` drains the Drive source: it repeats the six steps until the change log has no more pages, and exits with the P1.1 D5 code. On a first run this can be many batches. `orbit serve` does the same drain at each due time of the job's schedule (P5.1 D2, D6), under the job lock, with the failure backoff of P5.2 D2 on failure. Neither command knows about Drive or Rift; the source and the destination do. A job with no schedule is manual and runs only under `orbit run`. `orbit reset JOB --yes` deletes the state file; the next run does a first-run walk, and the destination's identical-content tests keep it cheap on the Rift side. [pass 1]

The Drive floor is [P6.3 D9](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md): a warning under 60 seconds, a one-second hard floor from P5.1 D7. The status endpoint of [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) D1 shows, for a Drive job, the last commit id and the last successful drain; Drive exposes no lag, so lag is the time since the last successful drain. For an OAuth credential it also shows the grant health from P6.6 Check: usable, or dead with the instruction to rerun `orbit auth drive`. A dead grant does not fail the health or ready paths (P6.6 D7). [pass 2]

### D6 — Shutdown in the middle of a batch

On SIGTERM or SIGINT, [P5.2](../phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md) D3 applies: finish the current batch if it can within the deadline, else abandon it. For a Drive batch this means: no new batch starts; a batch that is already past step 3 finishes steps 4 and 5, which are short; a batch still reading or uploading is abandoned, with its staged changes left under D4. The cursor is not moved by an abandoned batch. The container stop timeout of P5.3 D5 still applies. [pass 1]

## Invariants

- **L1 —** The saved cursor never points past a batch whose Rift commit has not succeeded or been confirmed unneeded. [pass 1]
- **L2 —** Repeating any step of any batch gives the same result as doing it once. [pass 1]
- **L3 —** The state file never holds a cursor and maps that disagree. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q11 | Whether staged changes found at the start of a run are tolerated or stop the run | this design uses no Rift route to discard uncommitted changes; a leftover is almost always from Orbit's own crash | D4 | Owner gate: A tolerate with a warning (recommended: the replay corrects content); B stop the run with a config-class error and have an operator inspect the branch |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, L1–L3, Q11 | First pass: six ordered steps with the cursor saved after the Rift commit, a crash table, a commit-already-exists shortcut, tolerated leftovers, the same behaviour under `run` and `serve`, and a shutdown rule | D1: saving the cursor before the commit, which loses a batch if the commit fails. D1: saving the cursor inside Rift only, which breaks the P1.3 state file. D3: relying on the shortcut for correctness, which a missing log entry would break. D4: discarding leftovers, which cannot be told from a live batch | owner, t446u/t447u (Drive files into Rift); D1–D6 proposed by designer, not reviewed |
| 2 | 2026-12-01 | draft | D5 | Status shows OAuth grant health and the `orbit auth drive` instruction when the grant is dead; health and ready stay process-level | D5: failing health when a grant dies, which would take a liveness probe down for an isolated job error | owner, t448u/t449u; D5 amendment proposed by designer, not reviewed |
