# P6.1 Sink seam and file batches

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q1 open.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md).
Feeds: [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md), [P6.3](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md), [P6.4](PHASE6_P6.4_RIFT_SINK.md), [P6.5](PHASE6_P6.5_CHECKPOINT_ORDERING_AND_RUN_MODES.md).
Research: none of its own; the Rift and Drive notes are in the [research index](indexing/README.md).

## Design explained

Until now every job ended in one place: a Cosmos table. P1.1 made the source an interface because it had two implementations, and left the destination as plain functions because it had one. Phase 6 adds a second destination, a Rift branch, and a second kind of thing to carry: whole files, not rows. This unit puts a seam where the second destination now justifies one, says what a file batch is, and says which source can feed which destination. It changes no behaviour of an existing Cosmos job. [pass 1]

Take the existing `orders` job: a Postgres source, no `type` on its target, so it is a Cosmos job and runs exactly as before. Take a new job `team-docs`: a Google Drive source and a target of type Rift. The loop is the same one: read the next batch after the checkpoint, hand it to the destination, wait for the destination to say the batch is safe, save the cursor. Only the batch contents and the destination differ. [pass 1]

## Context and scope

[P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) D1 and D2 own the interface and the config. [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md) owns the Cosmos behaviour and is not changed. [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) owns the checkpoint and the lock and is reused. The Drive source is P6.2 and P6.3, the Rift destination is P6.4, and the ordering rule that makes them crash-safe together is P6.5.

## Goals and non-goals

**Goals**

- **G1 —** A job names its destination, either Cosmos or Rift, and existing configs without that name keep working unchanged. [pass 1]
- **G2 —** A source says whether it yields rows or files, a destination says which it accepts, and a mismatch is a config error before anything is contacted. [pass 1]
- **G3 —** The destination decides when a batch is safe, and the checkpoint moves only after that, for both destinations. [pass 1]

**Non-goals**

- Rows into Rift, or files into Cosmos (Q1).
- A third destination, plugins, or a registry of sinks. Two are compiled in.
- Changing the Cosmos client, its limits or its retry rules.
- Merging, publishing or promoting Rift content.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Source interface (P1.1 D1) | Reading, the cursor, and the kind of batch | Yields batches and a cursor after each | Unchanged; gains a kind |
| Destination interface (new) | Writing one batch and knowing it is safe; a read-only check | One call to write, one to check, a log description | The Cosmos client (P1.2) or the Rift sink (P6.4) behind it |
| Runner | The loop, the checkpoint call, and the compatibility check at load | Same exit codes and summary line | P1.3 for the state file and lock |

## Decisions and rationale

### D1 — The destination becomes the second interface

P1.1 D1 kept the source as the only interface because only the source had two implementations. The destination now has two, so it gets the same treatment and no more. A destination has three duties:

| Duty | Meaning |
|------|---------|
| Check | Open the destination read-only and report whether the job is supported. Writes nothing. This is what `orbit check` calls. |
| Write | Take one batch, make it durable, and return only when it is safe to checkpoint. |
| Describe | Return a short, secret-free text for logs: the table, or the space and branch. |

The two implementations are `cosmos`, which is the P1.2 code behind this seam with its behaviour unchanged, and `rift`, which is [P6.4](PHASE6_P6.4_RIFT_SINK.md). Tests use an in-memory destination, as they use an in-memory source. Nothing else becomes an interface: mapping, the state file and the lock stay plain functions. [pass 1]

### D2 — The target says which destination it is

The `target` block of a job gains one field, `type`, with the values `cosmos` and `rift`. When `type` is absent the target is a Cosmos target, so every existing config is valid and behaves as before. The Cosmos fields are those of P1.1 D2: the base URL, the org, the table, and an optional token variable name. The Rift fields are:

| Field | Meaning | Secret? |
|-------|---------|---------|
| `api_url` | The Rift API address | No |
| `space` | The Rift space | No |
| `branch` | The branch Orbit writes, never `main`; see [P6.4 D2](PHASE6_P6.4_RIFT_SINK.md) | No |
| `path_prefix` | A folder inside the branch under which this job writes | No |
| `key_env` | The name of the environment variable that holds the Rift agent key; defaults to the variable the Rift CLI itself uses | Names a secret; holds none |
| `key_file` | A path to a file that holds only the key, for secret mounts; optional, exclusive with `key_env` | Names a file; holds none |

Fields from one type under the other type are errors, as are unknown keys. The `source` block gains the type `gdrive` ([P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md)). The config still has no field that can hold a secret (P1.1 D3). [pass 1]

### D3 — Which source may feed which destination

Each source declares a kind, rows or files. Each destination declares the kind it accepts. The runner checks the pair when it loads the config.

| Source kind | Cosmos destination | Rift destination |
|-------------|--------------------|------------------|
| Rows: Postgres, S3, Firecrawl, Notion | Supported, as today | Not supported in v1 (Q1) |
| Files: Google Drive | Not supported | Supported |

An unsupported pair exits 2, names both, and contacts nothing, like any other config error (P1.1 D5). [pass 1]

### D4 — "Safe" means durable at the destination

The meaning of P1.3 D2 is kept and made explicit for both destinations. For Cosmos, the batch is safe when every request built from it has been acknowledged. For Rift, the batch is safe when the Rift commit for it succeeded, or when the destination has confirmed that the batch needs no commit because nothing changed. A destination returns from the write duty only in one of those states. The runner writes the cursor after that return and not before. [pass 1]

### D5 — What a file batch contains

A file batch is a list of file operations plus the cursor after the batch, in the same way a row batch is a list of rows plus the cursor. There are two kinds of operation.

| Operation | Carries | Meaning |
|-----------|---------|---------|
| Upsert | The Drive file id, the path relative to the selected root, the size, the Drive checksum when one exists, the Drive version, the modified time, and the location of the bytes | This file should exist at this path with these bytes |
| Remove | The Drive file id, the last path Orbit gave it, and a reason: trashed, deleted or access lost, or moved out of scope | This file is no longer in scope |

Bytes are not held in the batch in memory. The source writes them to a temporary file in a work folder under the state directory, and the batch points at it. The destination reads from that file. The runner deletes the batch's temporary files after the checkpoint, and removes any left from a crashed run at start. A batch is capped by file count and by total bytes, both configurable, so a batch is also one Rift commit ([P6.4 D5](PHASE6_P6.4_RIFT_SINK.md)). Proposed defaults are 100 files and 256 MiB; they are design numbers, not facts about Drive or Rift. [pass 1]

### D6 — Counting, dry-run and rejected files

The summary line of P3.1 D1 reports files instead of rows for a file job: files written, files skipped as identical, files removed, bytes sent, and the commit id of the last commit. `--dry-run` (P3.1 D2) lists the operations the batch would do, reads Drive metadata and Rift checksums, downloads nothing, writes nothing, and moves no checkpoint. A file that cannot be fetched or exported, for a reason that belongs to that one file (not downloadable, too large, export too large, not found in the middle of a run), is a rejected file. It is written to the rejects file of P3.1 D3 with its id, path and reason, and counts against `max_rejects_per_run`, whose default of 0 means the run fails at the first one, as it does for rows. [pass 1]

## Invariants

- **L1 —** The cursor never moves past a batch whose destination write has not returned safe. [pass 1]
- **L2 —** A job with no `type` on its target behaves exactly as it did before Phase 6. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q1 | Should rows ever go to Rift (for example Postgres rows as files)? | Owner asked only for Drive files into Rift | D3 | Owner gate: A no, Rift takes only files in v1 (recommended: nothing asks for it, and it needs a file format decision); B yes later, as a new phase |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, L1–L2, Q1 | First pass: a destination interface with `cosmos` and `rift`, a `type` on the target, a source and destination kind check, an explicit meaning of safe, a file batch with bytes on disk, file counting, dry-run and rejected files | D1: a plugin registry, which two fixed implementations do not need. D2: a new top-level `sinks` section, which adds a second place to look. D5: bytes carried in memory, which fails for large files | owner, t446u/t447u (Drive files into Rift); D1–D6 proposed by designer, not reviewed |
