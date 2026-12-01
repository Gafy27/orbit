# P6.4 Rift sink

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q7, Q8, Q9, Q10 and blockers B-5, B-6, B-7 open.
Depends on: [P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md), [P6.3](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md).
Research: [Rift write and commit model](indexing/RIFT_WRITE_AND_COMMIT_MODEL.md), [Rift limits and checksums](indexing/RIFT_LIMITS_AND_CHECKSUMS.md).

## Design explained

The Rift sink takes file batches from a source and makes them a commit on a Rift branch. It decides where each file goes in the space, which branch it writes, how a batch becomes one commit, how it recognises content that is already there, what happens to files that leave Drive, and how it holds the Rift key. It never writes to `main` and never merges. [pass 1]

Take the batch from the contracts job: two edited PDFs, one renamed Google Doc and one removal. The sink works on the branch `agent/orbit/drive-contracts`. It looks up the two PDFs by checksum, finds that one already matches, and sends only the other. It puts the renamed Doc at its new path. Under the default delete rule it records the removal and leaves the file. It then makes one commit whose message carries the Drive cursor, and returns "safe" to the runner. A person later reviews the branch and merges it into `main`, or not. [pass 1]

## Context and scope

[P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md) defines the batch and the "safe" contract. [P6.3](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md) produces upserts and removals. [P6.5](PHASE6_P6.5_CHECKPOINT_ORDERING_AND_RUN_MODES.md) puts this sink's commit in order with the checkpoint. This unit owns everything that touches Rift.

## Goals and non-goals

**Goals**

- **G1 —** Every batch that changes anything becomes exactly one commit on a non-main branch; a batch that changes nothing makes no commit. [pass 1]
- **G2 —** Writing the same Drive state twice leaves the branch as it was. [pass 1]
- **G3 —** The Rift key never appears in a file, a log line, a commit message, the state file or the repository. [pass 1]
- **G4 —** Orbit never deletes a branch, never writes `main`, and never merges. [pass 1]

**Non-goals**

- Merging into `main`, which needs a human admin (Rift guide).
- A working clone on disk, or `rift push`.
- Rift locks, branch protection rules, or permissions. Orbit uses one agent key.
- Mirroring Drive permissions or revisions.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Rift client | HTTP calls, the key, conditional writes, upload addresses, retries | Stat, put, remove, list staged changes, commit, log | The documented Rift routes |
| Path mapper | Turning Drive names into Rift paths and settling collisions | A path per file, stable across runs | The file map in the cursor |
| Batch writer | Compare, stage, remove and commit for one batch | Returns safe or a classed failure | P6.1 D4 |

## Decisions and rationale

### D1 — Talk to the Rift HTTP API through one small client

The Rift agent guide documents the HTTP routes and says the key is sent as a bearer token. Orbit calls those routes directly through one small module of its own, rather than starting the `rift` command-line tool for each call. The routes used are: read a file's metadata at a ref, list uncommitted changes on a branch, put a file of up to 1 MiB in one call, ask for an upload address, link an upload, delete an object, commit, and read the log. Branch creation uses the branches route. No Rift client package is known to be published; the module is a few functions and tests against a fake server, like the Cosmos client. Gate Q7 asks whether to shell out to the command-line tool instead. [pass 1]

### D2 — Space, branch and their rules

The target names a space and a branch. The branch must not be `main` and must be a branch an agent may write. The Rift guide lets an agent create and delete branches only under its own `agent/<name>/` namespace, and keeps `main` protected. Orbit therefore requires the branch name to start with `agent/`, rejects `main` at config load (exit 2), and applies the naming rules Rift states: no dots, no two hyphens in a row, no leading or trailing hyphen in a segment. The server's answer is the authority; the local check only gives an early, clear error. [pass 1]

If the branch does not exist, the sink creates it from a configured base ref, by default `main`, once, and then uses it. Whether Orbit may create it or an operator must is gate Q10. Orbit never deletes a branch, whatever the guide allows for an agent's own branches. Orbit never merges: moving Drive content onto `main` is a person's decision, made by a human admin as the guide requires. A merge that removes files is refused by Rift until the admin allows deletes, which matters for D7. [pass 1]

The branch belongs to Orbit. People who want to edit the synced files do it on their own branches. [pass 1]

### D3 — Mapping a Drive file to a Rift path

The path is the job's `path_prefix`, then the file's path under the Drive root, then the file's name. For a Google-native file the name gets the extension of the chosen export. Names are made safe in one fixed way, so the same Drive state always yields the same path:

- A slash in a Drive name becomes another character; Drive allows names Rift cannot use as one segment.
- Control characters are removed, and a segment that would be empty, `.` or `..` is given a replacement name. Rift refuses those segments.
- Names are normalised to one Unicode form, and leading and trailing spaces and dots are trimmed.
- A path longer than a configurable maximum is shortened and given the file id suffix of the collision rule. Rift states no maximum (B-5), so the default is a conservative design number.

A rename or a move gives the file a new path. The sink removes the old path and puts the new one in the same commit, or, when the bytes are unchanged, can use the server-side move. A rename or move inside the root always takes the old path away, whatever `on_remove` says (D7), because the file still exists in Drive and keeping both paths would leave a stale duplicate. Such removals do not count toward the cap in D7. A merge of the branch into `main` then contains a deletion, which Rift refuses until an admin allows it. [pass 1]

Drive does not make names unique within a folder, so two files, or a file and a folder, can want one path. Collision rule: paths are compared without regard to case, since Rift states nothing about case sensitivity (B-5). The file that already owns a path in the cursor's file map keeps it. A newcomer gets the same path with its Drive file id, shortened, added before the extension. On a first run, with no map yet, the file with the smallest Drive id keeps the plain path. The decision is stored in the file map, so it does not change when a lower id appears later. [pass 1]

### D4 — Writing: conditional, small or large

For every upsert the sink writes with a precondition. If the path is absent on the branch, the write is create-only. If it exists, the write is conditional on the checksum just read. A refused precondition (HTTP 412) means something changed the path between the read and the write: the sink reads again once and writes again. If it fails twice, the file is a rejected file with class `outcome_unknown`. This overrides a foreign change to a file on Orbit's own branch, and logs it by path, since the branch is Orbit's (D2). [pass 1]

A file up to 1 MiB is written in one call. A larger file takes three steps: an upload address, a PUT of the bytes from the temporary file, then the link with the checksum and size. The address is valid for five minutes and for one object, so a transfer that does not finish in time starts again with a new address; the temporary file is on disk so it can be read again. The sink computes the MD5 of the bytes itself while it streams. Writes are staged, not committed, until D5. [pass 1]

### D5 — One commit per batch, carrying the cursor

After every operation of a batch has been staged, the sink commits once. The message has a first line that names the job and the counts: files written, files removed, files skipped. It ends with one line, in a fixed form that is parsed back, naming the job and holding the Drive cursor after the batch. The cursor is written as URL-safe text. Rift accepts a message of 1 to 2,000 characters, so a cursor that would not fit (the first-run cursor with its queue of folders) is replaced in the message by its phase and held token only. File names are not placed in the message: they come from Drive and are not trusted. [pass 1]

If nothing was staged, there is no commit. The sink checks this by listing the uncommitted changes on the branch before it commits, because the pages read do not say what Rift does with a commit that has nothing in it (B-6). The commit's author is recorded by Rift as the agent. [pass 1]

### D6 — Recognising identical content

Three tests, in order, cheapest first:

1. The cursor's file map holds the Drive version or checksum and the Rift checksum from the last write. If the Drive side has not changed, nothing is fetched or written.
2. For a binary, the sink asks Rift for the file's checksum at the branch path. For a single-part upload, Rift's checksum is the MD5 of the bytes, which is the same checksum Drive reports for binary files, so equal values mean equal content and the download is skipped.
3. For a Google-native file, or after any download, the sink compares the MD5 of the bytes it holds with Rift's checksum. Equal means skip.

A skipped file stages nothing, so a replayed batch produces no change and no commit. Rift's checksum for objects stored in several parts is not stated (B-5); for those, test 2 is not relied on, and test 3 uses the checksum from the last write recorded in the map. Whether re-putting identical bytes would register as a change is not stated (B-6), which is why the tests run before writing and not after. [pass 1]

### D7 — Deleted, trashed, moved-out and lost-access files

A Drive file can leave the root because it was trashed, deleted, moved elsewhere, or because the job lost access to it; the change log reports the last two the same way. The sink has one setting, `on_remove`, with two values.

| Value | Behaviour |
|-------|-----------|
| `keep` | The file stays on the branch. The map marks it gone and the summary counts it. A later untrash or move-back updates it in place. |
| `mirror` | The sink removes the path from the branch in the batch's commit. A remove of an absent path is treated as done. At most `max_removes_per_batch` removals are applied in one batch; past it the run fails with a clear class, so a lost-access event cannot empty the branch. |

Gate Q8 asks which default. The recommendation is `keep`. Rift keeps history, so a mirrored delete could be recovered from the log, but a lost permission looks like a mass deletion, and a merge that deletes files is refused until an admin allows deletes. Choosing `mirror` also means a first run that finds extra files under the prefix compares the branch tree to the Drive set and removes the strangers, under the same cap. [pass 1]

### D8 — The Rift key: a reference, never a value

The key is named by `key_env` (default: the variable the Rift tool itself uses) or `key_file` (a file that holds only the key), exactly one of them. The config never contains it, and the state file, the rejects file, logs and the status endpoint never print it. The redaction rule covers any text beginning with the key prefix Rift uses, and the Authorization header. The key is held in memory and sent as a bearer token. [pass 1]

Agent keys last 30 days by default or 90 if asked (Rift guide). A key that is still valid can be renewed by its holder; one that has expired needs its owner to renew it. Orbit does not renew keys. When Rift answers 401, the run ends with class `auth` and a log line that says the key was refused, and serve backs off as in P5.2. Gate Q9 asks whether to do more. The key should be a dedicated agent key with the write role in the one space it is used in. [pass 1]

### D9 — Sizes and other unknowns stay blockers

Rift states the inline limit of 1 MiB and the upload window of five minutes, and no maximum file size, no maximum path length and no case rule (B-5). The sink therefore rejects files above the configured `max_file_bytes` of [P6.3 D7](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md) and paths above the configured length, and says so. These are conservative design numbers. They are replaced by Rift's own when they are known. The sink also treats everything it reads from Drive as data: it stores bytes and never interprets them. [pass 1]

## Invariants

- **L1 —** The sink returns safe only after a commit succeeded or after confirming nothing needed committing. [pass 1]
- **L2 —** Every operation is repeatable: a put of identical content, a remove of an absent path and a move whose source is gone and whose target exists are all no-ops. [pass 1]
- **L3 —** No target of this sink is `main`, and Orbit never calls the merge or branch-delete routes. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q7 | HTTP API directly or the Rift command-line tool as a subprocess | The guide documents both; no client package is known | D1 | Owner gate: A HTTP API behind one module (recommended: no extra binary in the image, one failure mode to test); B the command-line tool, which handles chunking and key storage but adds an install and a process per call |
| Q8 | What happens in Rift when a file leaves Drive | Owner has not said whether Rift should mirror Drive | D7 | Owner gate: A `keep` by default, `mirror` opt-in with a cap (recommended); B `mirror` by default with the cap |
| Q9 | Whether Orbit should do more about agent key expiry than fail with class `auth` | Keys last 30 or 90 days; renewing an expired key needs the owner; the same family of question as P5.3 Q7 and P6.2 Q2 | D8 | Owner gate: A no renewal in Orbit, an operator renews and alerts on class `auth` (recommended); B a renew call before expiry, which needs to know the expiry date, not stated for the stored key |
| Q10 | Whether Orbit may create its branch | The guide allows an agent to create `agent/<name>/` branches | D2 | Owner gate: A Orbit creates it once from `main` (recommended: first run just works); B an operator creates it, and a missing branch is a config error |
| B-5 | Rift's maximum object size, maximum path length, case sensitivity, extra character rules, and the checksum form for multi-part objects | Not stated in the guide, README or shared contract | D3, D6, D9 | Ask the Rift owner, or read the lakeFS and S3 settings of the deployment, before BINDING; until then the config caps are design numbers |
| B-6 | What a commit with nothing staged does, whether stat on a branch sees staged objects, and whether re-putting identical bytes counts as a change | Not stated; the source suggests stat reads the branch through the same call as other refs | D5, D6 | A test on a scratch branch in the target space; the design is safe either way |
| B-7 | Why design-document commits by this agent to `main` of space `orbit` were accepted when the guide says agents cannot write to `main` | Observed on Gabriel's instruction; not investigated | none (D2 never targets main) | The Rift owner can say whether the space's policy differs from the guide |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G4, D1–D9, L1–L3, Q7–Q10, B-5–B-7 | First pass: a small Rift HTTP client, a non-main `agent/` branch, deterministic paths with sticky collision handling, conditional writes with inline and three-step routes, one commit per batch with the cursor in the message, three tests for identical content, `keep` and `mirror` removal with a cap, a key held by reference, and unknown limits as blockers | D2: writing to `main`, which the guide forbids for agents. D3: one path per Drive id with no folders, which loses the structure people read. D5: one commit per file, which floods the log. D5: file names in commit messages, which are untrusted text. D7: always mirror, which a lost permission can turn into a mass delete. D8: the key in the config | owner, t446u/t447u (Drive files into Rift); D1–D9 proposed by designer, not reviewed |
