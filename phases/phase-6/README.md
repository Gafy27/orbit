# Phase 6 — Google Drive source and Rift sink

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** one job reads files from a Google Drive folder or shared drive, sends only new, changed, moved and removed files, and posts them as commits on a non-main branch of a Rift space, with the Drive cursor saved only after the Rift commit succeeded, under both `orbit run` and `orbit serve`.

**Status:** designing (2026-12-01). Architecture pass 2, **DRAFT**, not reviewed. Design only: no program siblings, no tickets (Gabriel, chat t446u, t447u, t448u, t449u). Q12 is resolved: Personal mode. No live Drive call was made with any account, and no Rift write was made for research. Next: Gabriel answers the remaining open questions; the sandbox tests behind B-1, B-2, B-3, B-5, B-6, B-9 and B-10 run before any subphase goes BINDING.

## Boundaries

- The `Source` interface, the config and exit codes are [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md); the Cosmos client is [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md); the state file and lock are [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md). Phase 6 reuses all three and lists amendments below instead of editing them.
- The shared API client rules (pacing, retries, redaction, failure classes) are [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md); the Drive source reuses them.
- Schedules, serve, backoff, shutdown, health and deployment are [Phase 5](../phase-5/README.md); Phase 6 adds a Drive row to the schedule floors and nothing else.
- Not in this phase: DBOS, domain-wide delegation, writing to Drive, following shortcuts, push notifications from Drive, the device flow for Drive consent, a Notion consent adapter (the token-provider seam is ready for one), rows into Rift (Q1), merging into Rift `main`, deleting Rift branches, multi-host runs, a UI. OAuth with automatic renewal is in this phase (P6.6), which resolves Q2 and P5.3 Q7.

| File | Role |
|------|------|
| `PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md` | **draft** (2026-12-01) P6.1 Sink seam and file batches — D1–D6, L1–L2; a destination interface with `cosmos` and `rift`, a `type` on the target that defaults to Cosmos, a kind check between source and destination, "safe" defined for both, file batches with bytes on disk, rejected files. Q1 open |
| `PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md` | **draft** (2026-12-01, pass 3) P6.2 Google Drive source: auth and selection — D1–D7, L1–L2; a `gdrive` file source, a user OAuth grant as the default and a service account as an optional alternative, scope `drive.readonly`, one folder or shared drive per job, shortcuts skipped, read-only `check`. Q2 and Q12 resolved in P6.6 (Personal mode). Q3, B-1, B-8 open |
| `PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md` | **draft** (2026-12-01, pass 2) P6.3 Google Drive source: incremental sync, export, large files and quotas — D1–D9, L1–L3; a Changes page-token cursor with an initial listing, a scope filter by folder map, checksum and version tests, export formats, streamed downloads, request budget and failure classes, a 60-second warning floor. Q4–Q6, B-2–B-4 open |
| `PHASE6_P6.4_RIFT_SINK.md` | **draft** (2026-12-01) P6.4 Rift sink — D1–D9, L1–L3; a small Rift HTTP client, a non-main `agent/` branch, deterministic paths and collision rules, conditional writes, one commit per batch carrying the cursor, identical-content tests, `keep` or `mirror` removals, the key by reference. Q7–Q10, B-5–B-7 open |
| `PHASE6_P6.5_CHECKPOINT_ORDERING_AND_RUN_MODES.md` | **draft** (2026-12-01, pass 2) P6.5 Checkpoint ordering, crash safety, and run modes — D1–D6, L1–L3; six ordered steps, the cursor saved after the Rift commit, a crash table, a commit-exists shortcut, tolerated leftovers, `run` and `serve`, shutdown mid-batch; status shows OAuth grant health. Q11 open |
| `PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md` | **draft** (2026-12-01, pass 2) P6.6 OAuth token provider — D1–D8, L1–L3; a shared seam for access tokens, `orbit auth drive` with the loopback redirect and PKCE, an encrypted store (mode 600, key from an environment variable) plus an external-secret option, refresh before expiry and once after a 401, one refresh at a time per credential, dead grants as class `auth`. Consent screen is Personal mode (Q12). Resolves P5.3 Q7, P6 Q2 and Q12. Q13, B-1, B-9, B-10 open |

## Amendments listed here (earlier text is not edited)

| Earlier unit | What Phase 6 changes | Defined in |
|--------------|----------------------|------------|
| P1.1 D1 | The destination becomes a second interface, with `cosmos` and `rift`; the source declares a kind, rows or files | P6.1 D1, D3 |
| P1.1 D2 | `target` gains `type` (absent means Cosmos) and the Rift fields; `source.type` gains `gdrive` | P6.1 D2, P6.2 D1 |
| P1.1 D3 | Unchanged in rule: new fields only name secrets (`credentials_env`, `credentials_file`, `key_env`, `key_file`) | P6.2 D2, P6.4 D8 |
| P1.2 | The existing client is named the `cosmos` sink; behaviour unchanged; D1 (replay-safe tables only) applies to it alone | P6.1 D1 |
| P1.3 D1 | For a Drive job the cursor also holds the scope map and file map, as the S3 job's cursor holds its `done` map | P6.3 D2, D4 |
| P1.3 D2 | Same rule, stated per destination: the cursor moves after the destination returns safe | P6.1 D4, P6.5 D1 |
| P3.1 D1, D2, D3 | Summary line counts files for a file job; dry-run lists operations and downloads nothing; a rejected file is a reject | P6.1 D6 |
| P4.1 D7 | The empty-batch checkpoint applies to a Drive page with nothing in scope | P6.3 D3 |
| P5.1 D7 | One more floor: a Drive job under 60 seconds gets a warning | P6.3 D9 |
| P5.3 D1 | Status for a Drive job shows the last commit id, the last successful drain, and OAuth grant health (including a dead grant and the `orbit auth drive` instruction); lag is the time since the last drain; health and ready do not fail because a grant died | P6.5 D5, P6.6 D7 |
| P5.3 Q7 | Resolved: Orbit refreshes OAuth grants through the P6.6 token provider. Static tokens and API keys from the environment remain for sources that do not use OAuth. The text of P5.3 is not edited | P6.6 D8 |
| P6 Q2 | Resolved: a user OAuth grant with automatic renewal is the default for Drive; a service account remains an optional alternative | P6.2 D2, P6.6 D8 |
| P4.1 (static token) | An OAuth API source may use the P6.6 token provider instead of a static environment token. Firecrawl and a Notion internal integration stay on a static secret. No Phase 4 text is edited | P6.6 D1, D8 |

## Research facts that shaped the design

- **Drive:** the change log is account-wide and its tokens do not expire, so a folder job filters it with a folder map; there is no recursive folder query; exports are capped at 10 MB and have no checksum; binaries have an MD5; a list costs 100 quota units and a download or export 200, against 1,000,000 a minute per project, so quota does not set the schedule floor.
- **Rift:** a put stages and only a commit finalises; agent keys cannot write `main` and may touch only `agent/<name>/` branches; commit messages hold up to 2,000 characters; Rift's checksum for a single-part upload is an MD5, equal to Drive's for binaries; the inline limit is 1 MiB and an upload address lasts five minutes; no maximum file size is stated.
- **OAuth:** the device flow allows only `drive.appdata` and `drive.file`, not `drive.readonly`; the desktop loopback redirect is still supported and can request `drive.readonly`. Refresh tokens can die (revocation, six months unused, seven-day expiry in External Testing, live-token limits). The consent screen is Personal mode (Q12): no verification, and no seven-day Testing expiry.

## Open questions, with recommendations

| Id | Question | Recommendation |
|----|----------|----------------|
| Q1 | Should rows ever go to Rift? | No in v1; Rift takes only files |
| Q2 | OAuth refresh tokens for Drive (the same question as P5.3 Q7)? | **Resolved (pass 2, t448u/t449u):** OAuth with automatic renewal is the default; a service account remains an alternative. Designed in P6.6. |
| Q3 | One root per job, shortcuts skipped? | Yes |
| Q4 | Changes token or modified-time watermark? | Changes token with an initial listing |
| Q5 | Export formats for Docs, Sheets, Slides, Drawings? | Markdown, Excel, PowerPoint, PNG, overridable per type |
| Q6 | Drive schedule under 60 seconds: warn, error or unchecked? | Warn, following the P5.1 Q6 answer |
| Q7 | Rift HTTP API or command-line tool? | HTTP API behind one module |
| Q8 | Files that leave Drive: keep or mirror in Rift? | `keep` by default; `mirror` opt-in with a per-batch cap |
| Q9 | More than failing with class `auth` when the Rift key expires? | No; an operator renews, and alerts on class `auth` |
| Q10 | May Orbit create its own branch? | Yes, once, from `main`, under `agent/` |
| Q11 | Leftover staged changes at the start of a run? | Tolerate with a warning |
| Q12 | What audience for the Google Cloud consent screen? | **Resolved:** Personal mode, only Gabriel. No OAuth app verification, and no seven-day Testing expiry. |
| Q13 | Shape of the external-secret option? | A file or environment variable, with write-back to a writable file; no secret-manager API in v1 |

## Blockers (facts not verified)

| Id | Unknown | Unit | What would settle it |
|----|---------|------|----------------------|
| B-1 | Whether a security assessment still applies when this Personal-mode app stores Drive content in Rift (verification itself is officially exempt for Personal mode) | P6.2, P6.6 | The current verification page for Personal mode |
| B-2 | Whether the change log lists each file under a folder that is trashed or moved | P6.3 | A sandbox account test |
| B-3 | The error for an export over 10 MB, whether the long-running download method has another cap, and whether repeated exports are byte-identical | P6.3 | A sandbox account test |
| B-4 | Whether a scheduled batch syncer is an "external AI agent" under Google's policy starting 2027-02-01 | P6.3 | Google's policy page for the project |
| B-5 | Rift's maximum object size, path length, case rules, character rules, and multi-part checksum form | P6.4 | The Rift owner or the deployment's storage settings |
| B-6 | What a commit with nothing staged does, whether stat sees staged objects, and whether an identical re-put counts as a change | P6.4 | A test on a scratch branch |
| B-7 | Why agent commits to `main` of space `orbit` were accepted for design docs while the guide forbids them | P6.4 | The Rift owner |
| B-8 | Whether a normal Drive file can have more than one parent | P6.2 | The files reference or a sandbox test |
| B-9 | Whether a new Desktop-app client already authorizes every loopback URI of the documented form | P6.6 | One consent attempt in the project |
| B-10 | Whether the desktop authorization request must include an offline-access parameter to receive a refresh token | P6.6 | One consent attempt; the command fails clearly if no refresh token is returned |

Everything about Drive and OAuth in this phase comes from Google's published pages, retrieved 2026-12-01. Nothing was run against Drive, and no OAuth consent was performed.
