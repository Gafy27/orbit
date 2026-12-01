# P6.3 Google Drive source: incremental sync, export, large files and quotas

Status: draft (architecture pass 2, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q4, Q5, Q6 and blockers B-2, B-3, B-4 open.
Depends on: [P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md), [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md), [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P5.1](../phase-5/PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md).
Research: [changes note](indexing/DRIVE_CHANGES_VS_MODIFIED_TIME.md), [folder scope note](indexing/DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md), [download and export note](indexing/DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md), [quotas note](indexing/DRIVE_QUOTAS_AND_ERRORS.md).

## Design explained

After the first run, a Drive job must send only what changed: new files, edited files, renamed and moved files, and files that disappeared. This unit decides how Orbit finds those, how it turns each kind of Drive file into bytes, what it does with large files, and how it stays inside Drive's request budget. [pass 1]

Take the contracts folder after a week. Orbit holds a saved Changes position. It asks Drive what happened since: a contract was edited, one Google Doc was renamed, one PDF was moved into an archive folder outside the job's root, and a spreadsheet was trashed. Orbit turns that into three upserts and a removal, fetches the bytes for the edited and renamed files, and hands the batch to the destination. The saved position moves forward only after the destination says the batch is safe. [pass 1]

## Context and scope

[P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) fixed the credential and the root. This unit owns the cursor, the initial listing, the scope filter, the export and download rules, the limits and the quota behaviour. The destination (P6.4) and the ordering rule (P6.5) consume what this unit produces.

## Goals and non-goals

**Goals**

- **G1 —** An unchanged Drive folder produces no download and no Rift write. [pass 1]
- **G2 —** Edits, renames, moves, trashing, deletion and loss of access are all seen. [pass 1]
- **G3 —** A crash at any point resumes from the saved cursor and converges on the same Drive state. [pass 1]
- **G4 —** Request volume stays far below Drive's published limits. [pass 1]

**Non-goals**

- Push notifications from Drive's watch method, which need a public HTTPS endpoint.
- Reading old revisions, comments, permissions or labels.
- Converting between formats beyond Drive's own export.
- Parallel downloads of one file.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Cursor | The Changes position, plus the initial-listing progress and the scope and file maps | One opaque cursor per batch, saved by the runner | P1.3 D1 |
| Lister | The first full walk of the root | Upserts for every file in scope | P6.2 D3 |
| Change reader | Reading the change log and classifying each change | Upserts and removes, in log order | The cursor, the scope filter |
| Fetcher | Download, range resume, export, checksum check, temp files | Bytes on disk for each upsert, or a rejected file | Shared API client, quotas |

## Decisions and rationale

### D1 — The cursor is a Changes page token, with an initial full listing

Drive's change log marks a position with a token that does not expire, reports removals, and is returned in the order the changes happened. The cursor of a Drive job is that token. A watermark on modified time was weighed and rejected as the main cursor: it cannot say that a file was deleted or moved out, and it needs one list call per folder on every run even when nothing changed. [pass 1]

| Question | Changes token | Modified-time watermark |
|----------|---------------|-------------------------|
| Sees deletion, trashing, loss of access | Yes, as removal entries and file state | No: a deleted file just stops appearing |
| Sees a move out of the folder | Yes, the changed file's parents no longer reach the root | No |
| Cost when nothing changed | One list call of 100 quota units | One list call per folder, 100 units each |
| Can be limited to a folder by the request | No (only to one shared drive) | Yes |
| Ties and clock effects | None; order is the log's | Equal timestamps and boundary handling needed |
| First run | Needs a full listing, then the token | The same listing with a filter |

Gate Q4 asks the owner to confirm; the recommendation is the token. A periodic full re-listing to catch anything the log missed is possible later and is not in v1. [pass 1]

### D2 — The first run: fetch the token, then list

With no cursor, the job asks Drive for the starting token first and keeps it. Then it walks the root, folder by folder, emitting upserts in batches. When the walk ends, the cursor becomes the held token, and the next read is from the change log. A file edited during the walk shows up in the log after the held token, so it is corrected in the next pass. [pass 1]

While the walk is running the cursor holds the held token, the queue of folder ids still to walk, and the folder and page position in progress. A listing page token is valid for several hours, so if a long walk is interrupted for longer, the current folder is listed again from its start, which is safe because the destination skips identical content. The cursor also holds the scope and file maps of D4, so it can be large; it is the same idea as the S3 `done` map in [P2.2](../phase-2/PHASE2_P2.2_S3_SOURCE.md), stored in the same P1.3 state file. [pass 1]

### D3 — Later runs: read the change log from the token

The job asks for changes from the saved token, with removals included and the shared-drive flags set, at the largest page size, and only the fields it needs. For a shared-drive job the request names the drive, so the log is limited to it. It follows the next-page token until the log has no more pages, and then saves the new starting token Drive returns. Each page of changes becomes one or more batches. A page with nothing in scope still moves the cursor, and the destination is asked for nothing: this is the empty-batch checkpoint of [P4.1 D7](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md). [pass 1]

### D4 — Scope: the log covers the whole account, so Orbit filters it

The change log has no folder parameter. For a folder job, Orbit keeps two maps in the cursor: for each folder under the root, its parent folder, and for each file it has handled, the data P6.4 needs (the Rift path it assigned, the Drive version or checksum, and the checksum it sent). A change is in scope when following the file's parents through the folder map reaches the root. Folders are also changes: when a folder is created, renamed or moved, the map is updated, and the paths of everything beneath it change with it. A shared-drive job needs no filter, because the log is already limited to the drive. [pass 1]

| What the log says | What Orbit does |
|-------------------|-----------------|
| A file under the root, not seen before | Upsert at its path |
| A file already handled, content or version changed | Upsert at its path |
| A file already handled, name or parent changed, content same | Upsert with the new path; the destination moves it (P6.4 D3) |
| A file already handled, now trashed | Remove, reason trashed; if it is untrashed later, it appears as a normal change and is upserted |
| A removal entry for a handled file | Remove, reason deleted or access lost (the log cannot tell which) |
| A file already handled, now outside the root | Remove, reason moved out |
| A folder that left the root, or was trashed | Remove for every handled file beneath it, found from the maps, whether or not the log lists each one |
| A file outside the root, never handled | Ignored |

The last row is defensive: the pages read do not say whether the log lists each descendant when a folder is trashed or moved (B-2). [pass 1]

### D5 — Detecting "unchanged" before downloading anything

For a binary file, Drive reports an MD5 checksum, a size and a version. The destination can compare that MD5 with the one Rift holds ([P6.4 D6](PHASE6_P6.4_RIFT_SINK.md)), so a binary whose content did not change is not downloaded. For a Google-native file there is no checksum. Drive's version number rises on every change, including ones the user cannot see, so Orbit stores the version it last exported and exports again only when the version differs, then hashes the export before sending it. Metadata-only edits can therefore cause an extra export, never a missed change. [pass 1]

### D6 — Export formats for Google-native files

A Google-native file is exported in one format per type, chosen in the config, and the path gets that format's extension. Drive's published export set per type is in the [download note](indexing/DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md). Proposed defaults, for gate Q5:

| Drive type | Proposed export | Reason |
|------------|-----------------|--------|
| Document | Markdown | Plain text diffs and can be searched in Rift |
| Spreadsheet | Excel workbook | CSV and TSV carry the first sheet only |
| Presentation | PowerPoint | Keeps slides as slides; plain text drops them |
| Drawing | PNG | A viewable default |
| Google Vids, Forms, Sites | Not exported (skipped, P6.2 D4) | Not covered by the plain export call |

Exported content is limited to 10 MB by Drive. A file whose export exceeds it is a rejected file, class `bad_response`, with the reason `export too large`. The exact error Drive returns for this, and whether the long-running download method lifts the cap, are not stated in the pages read (B-3). Only one format per file is written in v1. [pass 1]

### D7 — Binary downloads and large files

A binary is streamed to a temporary file in the work folder, never held whole in memory. If the connection drops, the fetcher asks for the remaining bytes with a range request and continues. At the end the MD5 of the temporary file is compared with Drive's MD5; a mismatch is retried once from scratch, and then the file is rejected with class `bad_response`. Drive allows files up to 5 TB, which Orbit cannot move to Rift; a config limit `max_file_bytes` rejects larger files before any download, with the reason `too large`. The proposed default is 100 MiB. It is a design number, to be replaced once Rift's real ceiling is known (B-5 in the [phase README](README.md)). [pass 1]

### D8 — Request budget, retries and failure classes

The Drive source uses the P4.1 shared client. Drive meters requests in quota units: a list costs 100, a metadata read 5, a download or an export 200. The project may use 1,000,000 units a minute and a user 325,000. A daily egress limit of 1 TiB exists and is not yet enforced. The source starts with two requests in flight and a small pacing delay, both configurable, far under the limits ([quotas note](indexing/DRIVE_QUOTAS_AND_ERRORS.md)). A 401 on an OAuth job is first handed to the token provider, which refreshes once and lets the source retry, before the run is failed as `auth` (P6.6 D5, D7). [pass 2]

| Drive answer | Failure class | Behaviour |
|--------------|---------------|-----------|
| 401, or a token request refused | `auth` | For an OAuth job, call Recover once and retry the Drive request once (P6.6 D5). If the retry is also 401, or the grant is dead, the run fails with class `auth` and the operator is told to rerun `orbit auth drive`. A service-account job fails with class `auth` at once. Serve backs off per P5.2. |
| 403 for a rate or user-rate limit, and 429 | `rate_limited` | Wait with truncated exponential backoff and jitter, then retry; the run fails after the P4.1 retry budget |
| 403 for permissions on one file | `forbidden` | Rejected file (P6.1 D6) |
| 403 or 404 on the root | `config` | Run fails, exit 2 at `check`, exit 1 mid-run with the class in the log |
| 404 on a file in the middle of a run | none | The file vanished between listing and fetch: log it, skip it; the change log will report its removal |
| 500, 502, 503, 504 | `upstream` | Retry with backoff |
| Anything unparseable | `bad_response` | Run fails |

Two points are about the future rather than the present. Google's page on quotas says that Standard Tier limits and Scaled Tier billing take effect for all projects on 2027-04-01; Standard Tier never produces charges. The same page says that from 2027-02-01 external AI agents that call Workspace data must use Google's MCP servers or command-line tool. Whether a scheduled batch syncer counts as such an agent is not stated (B-4). [pass 1]

### D9 — Schedule floor for Drive jobs

An idle poll is one change-log call, 100 quota units, so even a one-minute schedule uses a tiny part of the budget. The floor is therefore not set by quota. It is set by the cost of Rift commits for trivial changes and by courtesy. [P5.1 D7](../phase-5/PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md) gets one more row, as a warning like the others: a Drive job scheduled more often than every 60 seconds, by interval or by cron ticks, gets one warning at start and at `check`, does not fail, and is still bounded by the one-second floor on every interval. A schedule of 15 minutes is the recommended starting point for a folder that people edit by hand. Gate Q6. [pass 1]

## Invariants

- **L1 —** The cursor never points past a change whose resulting batch has not been made safe by the destination (P6.1 L1). [pass 1]
- **L2 —** Replaying any span of the change log from a saved cursor leads to the same destination state as reading it once. [pass 1]
- **L3 —** No file's bytes are held whole in memory, and no temporary file outlives the checkpoint that follows its batch. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q4 | Changes token or modified-time watermark as the cursor | Both researched in the [changes note](indexing/DRIVE_CHANGES_VS_MODIFIED_TIME.md); owner has not picked | D1 | Owner gate: A Changes token with an initial listing (recommended: sees removals and moves, idle cost is one call); B watermark, simpler to scope but blind to deletes and moves |
| Q5 | Export format per Google-native type | Drive offers several per type; the owner has not said who reads the files | D6 | Owner gate: A Markdown, Excel, PowerPoint, PNG (recommended: text first for Docs, lossless for Sheets); B PDF for everything, a faithful view and no text; C configurable per job with these as defaults, which is what the table already allows |
| Q6 | Whether a Drive schedule under 60 seconds is a warning, an error or unchecked | P5.1 Q6 asked the same for API floors and is open | D9 | Owner gate: follow the P5.1 Q6 answer; recommended: warn |
| B-2 | Whether the change log lists each file under a folder that is trashed or moved | Not stated in the pages read | D4 | A sandbox test before BINDING; the design already covers it with the maps |
| B-3 | The error reason for an export over 10 MB, whether the long-running download method has a different cap, and whether repeated exports of an unchanged document are byte-identical | Not stated | D5, D6 | A sandbox test before BINDING |
| B-4 | Whether a scheduled batch syncer is an "external AI agent" under Google's policy of 2027-02-01 | The quotas page names the rule and not the classification | D8 | Check the linked policy page for the Google Cloud project's status before relying on REST access after that date |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G4, D1–D9, L1–L3, Q4–Q6, B-2–B-4 | First pass: a Changes token cursor with an initial listing taken after fetching the token, a scope filter by folder map, change classification, a checksum or version test before downloading, per-type export defaults, streamed downloads with range resume and an MD5 check, a size cap, request pacing and failure classes, a 60-second warning floor | D1: modified-time watermark as the main cursor. D1: re-listing everything every run, which costs a list call per folder each time. D4: following only changes that name the root as a parent, which misses nested folders. D7: whole-file in-memory downloads. D8: push notifications, which need a public endpoint | owner, t446u/t447u (Drive files into Rift); D1–D9 proposed by designer, not reviewed |
| 2 | 2026-12-01 | draft | D8 | A 401 on an OAuth job is recovered once through P6.6 before the run is failed as `auth` | none | owner, t448u/t449u; D8 amendment proposed by designer, not reviewed |
