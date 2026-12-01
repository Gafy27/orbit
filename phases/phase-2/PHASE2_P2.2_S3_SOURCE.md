# P2.2: S3 prefix source (JSONL and CSV)

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) `Source`; [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) per-job JSON state file.
Research: [`indexing/SOURCE_LIBRARIES.md`](indexing/SOURCE_LIBRARIES.md).

## Design explained

A job points at `s3://bucket/prefix/` and one `format`. Each run lists the prefix, reads every object whose key+ETag is not already in the completed map of the job's state file, in key order, one object at a time, streaming records into batches. The cursor inside an object is a record count, so a crash resumes mid-file. Credentials come from the AWS default chain.

## Decisions

### D1 — What gets read

- `ListObjectsV2` over the whole prefix every run. Only keys ending in the format's extensions are considered (`.jsonl`, `.ndjson`, `.jsonl.gz` / `.csv`, `.csv.gz`); that already skips `_SUCCESS`, `.crc` and folder markers. No include/exclude globs.
- State (inside the job's single P1.3 JSON file): `cursor = { done: { key: etag }, current: { key, etag, records } | null }`. A key is read when it is not in `done` or its ETag differs. A file that arrives with an earlier-sorting name is still found. No `after_last_key` mode.
- A changed ETag re-reads the object from record 0. Safe on every supported target: P1.2 D1 already refuses unkeyed append-only tables, and upsert / `key_exists` make the re-read harmless.
- Deleted objects are ignored. [pass 2]

### D2 — Cursor inside an object

`{ key, etag, records }`. On resume, re-open the object with `GetObject` **`IfMatch: etag`**; if it changed, restart from 0. Skip `records` parsed records (counting rejected ones too, so the count is stable). No byte offsets: they do not survive gzip. An object moves into `done` when its last batch is acked; an empty object goes into `done` immediately. The whole cursor is rewritten atomically after each acked batch (P1.3 D1–D2). [pass 2]

### D3 — Formats

| `format` | Reader |
|----------|--------|
| `jsonl` | `readline` over the stream, gunzip when the key ends in `.gz`. A line that is not a JSON object is a rejected record, not a crash. Blank lines are skipped. |
| `csv` | `csv-parse` stream, header row required, `delimiter` configurable (default `,`), gunzip on `.gz`. Values are strings; P2.3 types them. |

No Parquet in v1, no extension sniffing, no `Content-Encoding` detection. Memory: one object open, one batch buffered. [pass 2]

### D4 — Auth and access

AWS default credential chain; optional `region`, `endpoint`, `force_path_style` (MinIO for local dev, R2). IAM needs only `s3:ListBucket` (prefix-scoped) and `s3:GetObject` on `prefix*`. `orbit check` lists one page. [pass 2]

## Acceptance

- 3 `.jsonl.gz` files of 100k lines: 300k records sent, memory flat, 3 keys in `done`.
- Add a file that sorts before the others: the next run sends only that file.
- Rewrite one file: only that file is re-read.
- Kill mid-file at record 40,000: the next run resumes there (± one batch); overwrite the file before resuming and it restarts from 0.
- Same data as JSONL and CSV produces identical Cosmos rows.

## Open questions

- **Q1.** Is Parquet actually needed? If yes, it gets its own subphase later (library choice, row groups), not a branch inside this one.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D6 | First pass. | Last-key watermark only; byte offsets. | — (requested by Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D4 | Roast. Fixed: resume could read a silently replaced object (now `IfMatch`), record count ambiguity with rejected lines, empty objects never marked done, changed ETag on unkeyed lake targets duplicating rows. Deleted: Parquet (+ row-group skip, `max_row_group_mb`, library question), `after_last_key` mode, include/exclude globs, junk-file list (replaced by extension filter), extension sniffing, `Content-Encoding` detection, CSV quote/null-token knobs. Closed Q2/Q3. | — | — (roast requested by Gabriel, chat t423u) |
