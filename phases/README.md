# Orbit phases (plan)

Status: **DRAFT** (Phases 1–3 pass 2, roasted 2026-11-27; Phase 4 pass 1, 2026-12-01; Phase 5 pass 1, 2026-12-01; Phase 6 pass 2, 2026-12-01). Design only: no `_PROGRAM.md` siblings, no `_TICKETS.md` (Gabriel, chat t418u, t423u). One row per phase. New phases start from [`_template/`](_template/). Status flow per subphase: `draft` → `BINDING` (Gabriel's yes) → program → tickets → `landed`.

| Phase | Objective | Status |
|-------|-----------|--------|
| [Phase 1: Core sync loop and Cosmos client](phase-1/README.md) | `orbit run JOB` sends a source's batches into a Cosmos table within its limits, retries per the API's `retryable` contract, and after a crash resumes from the last acknowledged batch without creating duplicates. | designing, DRAFT pass 2 |
| [Phase 2: Source connectors](phase-2/README.md) | The same job reads a Postgres table/view by keyset or the JSONL/CSV files under an S3 prefix, with credentials from the environment, and later runs send only new or changed data. | designing, DRAFT pass 2 |
| [Phase 3: Running it in production](phase-3/README.md) | An operator schedules `orbit run`, reads what happened from the exit code and summary log line, previews a job with `--dry-run`, and sees which rows were rejected and why. | designing, DRAFT pass 2 |
| [Phase 4: API sources (Firecrawl and Notion)](phase-4/README.md) | One job pulls records from an external HTTP API, first Firecrawl and Notion, and upserts them into a Cosmos table, resumes after a crash without repeating paid work where the API allows it, and sends only changed data where the API can filter. | designing, DRAFT pass 1 (2026-12-01), not reviewed |
| [Phase 5: Persistent service](phase-5/README.md) | `orbit serve` runs as a long-running Node process that starts every scheduled job on its own interval or cron expression, keeps one run at a time per job, resumes from the existing checkpoints after a crash or a reboot, and can be observed through logs and a small HTTP surface, while `orbit run` remains available for one-off and cron use. | designing, DRAFT pass 1 (2026-12-01), not reviewed |
| [Phase 6: Google Drive source and Rift sink](phase-6/README.md) | One job reads files from a Google Drive folder or shared drive, sends only new, changed, moved and removed files, and posts them as commits on a non-main branch of a Rift space, with the Drive cursor saved only after the Rift commit succeeded, under both `orbit run` and `orbit serve`. | designing, DRAFT pass 1 (2026-12-01), not reviewed |

## Subphases

| Id | Doc | One line | Depends on |
|----|-----|----------|------------|
| P1.1 | [Core loop, config and CLI](phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) | One `Source` interface and a plain loop, YAML + `zod`, env-only secrets, `run`/`check`/`reset`, exit codes 0–3. | — |
| P1.2 | [Cosmos client](phase-1/PHASE1_P1.2_COSMOS_SINK.md) | `/describe` once, replay-safe tables only, one request set per field-set group (rows/bytes limits, sequential), `Prefer`/`on_conflict` for upsert, lake per-row status, retry by `retryable`. | P1.1 |
| P1.3 | [Checkpoint and lock](phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) | One atomic JSON state file per job written after ack; pid lockfile. | P1.1, P1.2 |
| P2.1 | [PostgreSQL batch source](phase-2/PHASE2_P2.1_POSTGRES_SOURCE.md) | Keyset on `(watermark, key)` with a DB-text cursor and one cutoff per run, full mode, DSN passed to `pg` as-is. | P1.1, P1.3 |
| P2.2 | [S3 prefix source](phase-2/PHASE2_P2.2_S3_SOURCE.md) | List prefix, completed `{ key: etag }` map + current `{ key, etag, records }` in the job's JSON state file, JSONL/CSV (gzip), `IfMatch` resume. | P1.1, P1.3 |
| P2.3 | [Row mapping](phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md) | Rename + drop unknown fields, lossless Postgres values, CSV typed by `/describe`, no `null` padding (field-set groups), local key check. | P1.2, P2.1, P2.2 |
| P3.1 | [Run operations](phase-3/PHASE3_P3.1_RUN_OPERATIONS.md) | JSON-line logs + summary line, `orbit run --dry-run`, rejects JSONL file with `max_rejects_per_run` (default 0), any external scheduler. | Phase 1, Phase 2 |
| P4.1 | [API source contract](phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md) | One `api` source type, a six-duty connector contract, one shared API client (pacing, retries, redaction), a cursor that holds resume state only, no billable call in check or dry-run. Amends P3.1 D1, D2; clarifies P1.3 D2. | P1.1, P1.3, P3.1 |
| P4.2 | [Record mapping and keys](phase-4/PHASE4_P4.2_RECORD_MAPPING_AND_KEYS.md) | Key from the API's own stable id, flat records, upsert tables only, no host-generated values, oversize rows rejected. Amends P1.2 D2, P2.3 D1; stricter than P1.2 D1. | P4.1, P1.2, P2.3 |
| P4.3 | [Firecrawl connector](phase-4/PHASE4_P4.3_FIRECRAWL_CONNECTOR.md) | Scrape, crawl and map; crawl is a job flow with a saved job handle, an explicit page limit and polling only. | P4.1, P4.2 |
| P4.4 | [Notion connector](phase-4/PHASE4_P4.4_NOTION_CONNECTOR.md) | One data source per job, a `last_edited_time` watermark, self-windowing past the 10,000-result cap, pinned API version, optional markdown body. | P4.1, P4.2 |
| P5.1 | [Serve process and scheduler](phase-5/PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md) | `orbit serve`, per-job interval or cron with an optional global default, manual jobs stay on `orbit run`, process lock plus the existing job lock, unchanged checkpoints. | P1.1, P1.3, P3.1 |
| P5.2 | [Failure, backoff and shutdown](phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md) | A failing job does not stop the process or the other jobs; exponential backoff; SIGTERM finishes or abandons the current batch without moving the checkpoint. | P5.1, P1.3 |
| P5.3 | [Health, status and deployment](phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) | Health, ready and status HTTP paths, JSON logs, restart required for config, Docker `unless-stopped` with Docker enabled at boot, a persistent volume, resume from the checkpoint. | P5.1, P5.2, P3.1 |
| P6.1 | [Sink seam and file batches](phase-6/PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md) | A destination interface with `cosmos` and `rift`, a `type` on the target (absent means Cosmos), a kind check between source and destination, file batches with bytes on disk, rejected files. Amends P1.1 D1, D2; names the P1.2 client. | P1.1, P1.2, P1.3, P3.1 |
| P6.2 | [Google Drive source: auth and selection](phase-6/PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) | A `gdrive` file source, a user OAuth grant as the default and a service account as an optional alternative, scope `drive.readonly`, one folder or shared drive per job, shortcuts skipped, read-only `check`. | P6.1, P6.6, P4.1 |
| P6.3 | [Google Drive source: incremental sync, export, large files, quotas](phase-6/PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md) | Changes page-token cursor with an initial listing, scope filter by folder map, checksum and version tests, export formats, streamed downloads, request budget, a 60-second warning floor. | P6.1, P6.2, P1.3, P4.1, P5.1 |
| P6.4 | [Rift sink](phase-6/PHASE6_P6.4_RIFT_SINK.md) | Non-main `agent/` branch, deterministic paths with collision rules, conditional writes, one commit per batch carrying the Drive cursor, identical-content tests, `keep` or `mirror` removals, the Rift key by reference only. | P6.1, P6.3 |
| P6.5 | [Checkpoint ordering and run modes](phase-6/PHASE6_P6.5_CHECKPOINT_ORDERING_AND_RUN_MODES.md) | Cursor saved only after the Rift commit, a crash table, a commit-exists shortcut, same behaviour under `orbit run` and `orbit serve`. | P6.1, P6.3, P6.4, P5.1, P5.2 |
| P6.6 | [OAuth token provider](phase-6/PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md) | A shared seam for access tokens, `orbit auth drive` with the loopback redirect, an encrypted token store, automatic refresh, one refresh at a time per credential, dead grants as class `auth`. Resolves P5.3 Q7 and P6 Q2. | P1.1, P1.3, P4.1, P5.2, P5.3 |

## Dependency map

```text
P1.1 ──► P1.2 ──► P1.3 ──► P2.1 ─┐
                     └───► P2.2 ─┼─► P2.3 ──► P3.1
```

Phase 4 follows Phase 3: P3.1 → P4.1 → P4.2, then P4.3 (Firecrawl) and P4.4 (Notion) in either order.

Build order proposal: P1.1 → P1.2 → P1.3 → P2.1 → P2.3 (Postgres path end to end) → P2.2 → P3.1 → P4.1 → P4.2 → P4.4 (Notion, cheapest to probe) → P4.3 → P5.1 → P5.2 → P5.3 → P6.1 → P6.6 → P6.2 → P6.3 → P6.4 → P6.5.

Phase 5 follows the jobs it will run: P3.1 → P5.1 → P5.2 → P5.3. API sources in Phase 4 are optional at serve time; a Postgres-only serve can land without them.

Phase 6 follows the pieces it reuses: P6.1 needs P1.1 to P1.3 and P3.1, P6.6 (the OAuth token provider) needs P1.1, P1.3, P4.1 and the Phase 5 observation rules, P6.2 and P6.3 need P6.1, P6.6 and the P4.1 client rules, P6.4 needs P6.1 and P6.3, and P6.5 ties P6.3 and P6.4 to the checkpoint. A Drive job runs under `orbit run` without Phase 5; under `orbit serve` it needs P5.1 and P5.2. The Drive source and the Rift sink do not depend on the Phase 4 connectors, only on its shared client rules; Phase 4 OAuth APIs may later reuse P6.6.

## Cross-phase rules (proposed)

- Secrets come only from the environment or the AWS credential chain. The config holds env var names, never values. Nothing logs a DSN, password, token or presigned URL.
- Only replay-safe Cosmos tables are supported (P1.2 D1), so delivery is at-least-once and a re-send changes nothing.
- A checkpoint moves only after every request built from that batch is acknowledged (P1.3 D2). State is one atomic JSON file per job; no SQLite.
- Exit codes everywhere: `0` done, `1` run failed (failure class in the log line), `2` bad config, `3` job already running (P1.1 D5).
- Every Cosmos fact is re-checked against `stage1-deploy` before its subphase goes BINDING (see [phase-1 research](phase-1/indexing/README.md)).
- API sources (Phase 4) hold their secrets only in environment variables, never send a billable request in `check` or `--dry-run`, and accept only `upsert` tables because API records change (P4.1 D5, P4.2 D4; Q5 open).
- Phase 5 supersedes the P3.1 D4 decision of no daemon, no `--loop`, and no SIGTERM handling, and the roast rejection of those (P3.1 changelog, pass 2). The text of P3.1 is not edited. `orbit run` remains the one-shot command, including for manual jobs. Serve is the long-running command (P5.1 D1, D2).
- After a reboot or a crash, serve is brought back by its supervisor (Docker `unless-stopped` with the Docker daemon enabled at boot, or a systemd, pm2, or Windows service alternative), with the state directory on a persistent volume, and it resumes from the existing P1.3 checkpoints (P5.3 D4).
- Phase 6 amends, by listing and not by editing, P1.1 D1 and D2 (the destination is a second interface; `target` gains `type`, absent means Cosmos; `source.type` gains `gdrive`), P1.2 (the existing client is the `cosmos` sink, behaviour unchanged), P1.3 D1 and D2 (a Drive cursor also holds the scope and file maps; the cursor moves after the destination returns safe), P3.1 D1 to D3 (file counts, dry-run, rejected files), P4.1 D7 (empty-batch checkpoint applies to a Drive page), P5.1 D7 (a Drive schedule under 60 seconds warns) and P5.3 D1 (Drive status fields). The full list is in the [Phase 6 README](phase-6/README.md).
- P6.6 resolves P5.3 Q7 and P6 Q2, by listing and not by editing those documents: Orbit refreshes OAuth grants through a shared token provider (`orbit auth`, an encrypted store, refresh before expiry and once after a 401). A static token or API key from the environment remains for sources that do not use OAuth (P4.1 is not otherwise changed). A Drive job defaults to a user OAuth grant and may still use a service account (P6.2 D2).
- A Drive job saves its cursor only after the Rift commit for that batch succeeded or was confirmed unneeded, and every sink operation is repeatable, so a crash at any step is safe (P6.5 D1, D2).
- The Rift sink writes only a non-main branch under `agent/`, never merges, never deletes a branch, and takes the Rift key only from an environment variable or a file reference, never from the config, the state file, a log, or the repository (P6.4 D2, D8). The Drive credential follows the same rule (P6.2 D2).
- Drive facts come from Google's pages retrieved 2026-12-01 and Rift facts from its guide and source; nothing was run against Drive. Unverified facts are blockers B-1 to B-8 in the Phase 6 README.
