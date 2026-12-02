# P7.2 Catalog, collections, and sync modes

**Status:** **DRAFT** (2026-12-01, pass 3)
**Kind:** Decision
**Depends on:** P7.1 (generic core, required destination type); P6.1 (Check, Write, Describe); P1.3 (checkpoint after ack); P3.1 (rejects); P4.2 (API records and upsert); Airbyte Protocol and catalog guide, retrieved 2026-12-01
**Feeds:** P7.3, P7.4; listed amendments to P1.1, P1.3, P4.2, P6.1
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

P6.1 has a destination interface and a kind-match table that says rows go to Cosmos and files go to Rift. Pass 1 of this subphase replaced that table with capabilities and needs. Gabriel rejected that vocabulary and asked for an Airbyte-style solution (chat t455u), then asked how the job config is shaped (chat t456u), and asked to name the units collections, because Orbit is not a streaming system (chat t457u). This pass replaces the matching model with a catalog of collections, a discover command, and a configured catalog in the job file. Ack still happens only after a successful write, as in Airbyte's state rule and in P1.3.

## Problem or Decision

What does a source expose, what does a destination declare, what does the job file contain, how does the operator learn the catalog without hand-writing it, and when may state be saved?

## Constraints (locked unless reopened)

- L1. The destination interface stays Check, Write and Describe (P6.1 D1). Discover is a source-side command, not a fourth destination duty.
- L2. The cursor, or collection state, moves only after the destination reports an acknowledgement (P7.1 L1, P1.3 D2).
- L3. A missing `target.type` is a configuration error, exit 2 (P7.1 D3). Discover and Check both require an explicit source type; Check also requires an explicit destination type.
- L4. Design is prose and tables only. No code, no snippets, no YAML, no JSON, no signatures. Earlier phase text is not edited.

## Decision and design

**D1. A source exposes a catalog of collections. `orbit discover` prints that catalog so the operator does not hand-write it.** [pass 3]

The catalog is the source's list of collections it can offer, given the job's source type and source configuration. Examples: a Postgres table, a Notion data source, a Drive folder, a Firecrawl crawl, an S3 prefix, or an API resource. The catalog is produced by the source connector. It is read-only in the sense Airbyte uses: the operator does not invent collection names the source did not offer.

`orbit discover JOB` is a new command, in the same family as `orbit check` and `orbit run` (listed amendment to P1.1). It uses the job's source type, source configuration, and credentials. It prints, for each collection: the name, whether it holds records or files, the supported source sync modes, the default cursor field if any, the default primary key if any, and whether the cursor is source-defined. It does not print a full schema in this phase. It does not write to a destination, and it does not move a checkpoint. It may make read-only listing calls to the source. It must not start a paid crawl, start a write, or otherwise change the source. Exit 0 on success, exit 2 on bad source configuration, exit 1 if the source cannot be reached or listed.

Check may run the same listing in order to validate the job. Discover does not replace Check: Discover describes what the source offers; Check judges whether the job's configured catalog is legal for both the source and the destination.

**D2. Each collection declares a closed set of facts. The core does not learn them from a product name.** [pass 3]

| Fact | What it means |
|------|----------------|
| Name | The collection's name in the source catalog |
| Nature | Records or files, not a mix in one collection |
| Supported source sync modes | `full_refresh`, `incremental`, or both. If the list is empty, `full_refresh` is assumed, as in Airbyte |
| Source-defined cursor | If true, the source tracks what is new internally (for example a Drive changes token, or a Firecrawl job handle). A configured cursor field is then ignored |
| Default cursor field | Used for `incremental` when the cursor is not source-defined and the job does not override it |
| Default primary key | Used when the destination sync mode is `append_dedup` and the job does not set a primary key |

Orbit does not put a JSON schema language in the catalog in this phase. Field mapping for HTTP remains the mapping table in P7.6. Lake schema remains a Cosmos connector concern (P7.3).

**D3. Each destination declares the destination sync modes it supports, and whether it accepts records, files, or both.** [pass 3]

The destination sync modes are Airbyte's three, and only those:

| Mode | What the destination does |
|------|---------------------------|
| `append` | Add this run's data to whatever already exists, without deduplicating |
| `append_dedup` | Add this run's data and deduplicate on the primary key (an upsert or an idempotent write, as the connector implements it) |
| `overwrite` | Replace whatever already exists for that collection's destination target with this run's data |

The destination also declares whether it accepts record collections, file collections, or both. That is part of the same declaration, not a second matching system. Batch size and byte limits stay inside the destination connector; the core or the connector splits a Write to fit them. The job may set a lower cap, never a higher one than the connector will accept.

**D4. The job file holds a configured catalog: a list of collections to run, and how.** [pass 3]

The job still names one source type and one destination type. It also holds a configured catalog, which is a list of collections. Each entry in that list has:

- A name, which must be a collection the source catalog offers.
- A source sync mode, `full_refresh` or `incremental`, which must be one the collection supports.
- A cursor, used when the source sync mode is `incremental`. It is required unless the collection has a source-defined cursor, or a default cursor field the job is content to use. Resolution follows Airbyte: a source-defined cursor cannot be overridden; else the job's cursor; else the default cursor field; if none of those is present, Check fails with exit 2.
- A destination sync mode, `append`, `overwrite`, or `append_dedup`, which must be one the destination supports.
- A primary key, required when the destination sync mode is `append_dedup`, and ignored otherwise. If the job omits it and the catalog has a default primary key, that default is used. If both are missing, Check fails with exit 2.
- A destination-specific target: the place this collection is written. For Cosmos, that is a table. For Rift, that is a path prefix. For HTTP, that is the request URL, or a path on the job's destination URL, when the job has more than one collection. Secrets still appear only as environment variable names or token-provider credentials, never as values.

A job may list one collection or several. All listed collections share the job's source type and destination type. A connector that only offers one collection simply has a one-item catalog.

**D5. `orbit check` validates the configured catalog against both the source catalog and the destination declaration, and exits 2 on a mismatch.** [pass 3]

Check, after confirming `source.type` and `target.type` are present (P7.1 D3), does at least the following for the collections list:

- The list is present and not empty.
- Every named collection exists in the source catalog.
- The collection's nature is accepted by the destination (records or files).
- The source sync mode is in that collection's supported modes.
- The destination sync mode is in the destination's supported modes.
- The cursor resolves, when the source sync mode is `incremental`.
- The primary key is present, when the destination sync mode is `append_dedup`.
- The destination-specific target is present and legal for that destination (for example, a Cosmos table name, a Rift prefix).

A mismatch is a configuration error, exit 2. Describe reports the source catalog, the destination's supported modes, and the job's configured catalog, in operator terms. Check and Describe do not write and do not move a checkpoint.

`incremental` plus `append` is legal if both sides support those modes. It can create duplicates under at-least-once delivery. Check warns. `append_dedup` is the recommended pair when a primary key exists.

**D6. State is per collection, stored in the existing job state file, and saved only after an acknowledgement. Acknowledgement semantics stay inside each connector.** [pass 3]

Each collection has its own state (the cursor and any other resume data for that collection). That state lives in the one atomic job state file already designed in P1.3; it is not a second store. A single-collection job looks like today's checkpoint. A multi-collection job may advance one collection's state without advancing another's.

The core saves a collection's state only after the destination reports that the written work is acknowledged, including a consecutive acknowledged prefix. This is the same rule as P1.3 D2, and the same idea as Airbyte: a destination emits state only after the records before it have been successfully written.

How a connector decides that something is acknowledged stays inside that connector. The core does not parse a lake per-row status, a Rift commit, or an HTTP status list. The connector reports what is acknowledged. Cosmos may use per-item lake status, Rift may use a successful commit, HTTP may use a whole-request success list (P7.7). Those remain connector-internal.

**D7. Today's destinations declare the following. Behaviour of the connectors is unchanged except as listed amendments.** [pass 3]

| Destination | Accepts | Supported destination sync modes | Destination-specific target | Notes |
|-------------|---------|----------------------------------|-----------------------------|-------|
| Cosmos | records | `append_dedup` | a table | Maps a replay-safe upsert table to `append_dedup`. Overwrite is not offered. `append` is not offered while P1.2 allows only replay-safe tables; if that rule is later amended for append-only lake tables, those would map to `append` |
| Rift | files | `append_dedup`, `overwrite` | a path prefix | `append_dedup` writes by path and keeps files in the prefix that this run did not touch (the keep behaviour in P6.4). `overwrite` replaces the prefix with this run's set (the mirror behaviour in P6.4). Records are not accepted until P6 Q1 is resolved |
| HTTP | records | `append`, and `append_dedup` when an idempotency key is enabled or an upsert-style endpoint is configured | the request URL, or a path on the job's destination URL | Overwrite is not offered: a generic HTTP API has no standard replace-the-collection verb. Files remain out of scope for this connector (P7.4) |

## Consequences

- The core can run any source against any destination without a product matrix. What is legal is in the catalog, the destination declaration, and the job's collections list.
- Operators learn the catalog with `orbit discover` and fill a collections list, including a per-collection destination target, instead of hand-writing source internals.
- Kind routing of the form "Drive goes to Rift, rows go to Cosmos" is gone. A file collection can target any destination that accepts files; a record collection can target any destination that accepts records and the chosen destination sync mode.
- P1.1, P1.3, P4.2 and P6.1 are listed as amended. Their text is not edited.
- Q9, about whether upsert and idempotent were interchangeable as a replay stance, is withdrawn. Destination sync modes replace that vocabulary.

## Alternatives considered

- Keep capabilities and needs as the matching language. Rejected: Gabriel asked for an Airbyte-style solution and disliked that vocabulary (chat t455u).
- Use Airbyte's name for the catalog units. Rejected: Gabriel asked for collections, because Orbit is not a streaming system (chat t457u).
- Require the operator to hand-write the catalog with no discover command. Rejected: Airbyte's discover exists so the operator does not invent the list, and Gabriel asked about the config shape (chat t456u).
- Let the core parse destination-specific acknowledgements. Rejected: Airbyte treats state contents as a black box, and the core must stay product-agnostic (P7.1).
- Offer Cosmos `overwrite` or generic HTTP `overwrite` in this phase. Rejected: neither connector has a specified replace-the-collection behaviour today.

## Notes and residual risks

- Airbyte also attaches a schema to each catalog unit. This phase keeps the catalog small and leaves schema to existing connector behaviour.
- Discover that must list a remote source can fail when the source is down; that is a run failure of discover (exit 1), not a reason to skip Check.
- Incremental plus append can duplicate under a crash-replay. The warning in D5 is the disclosure.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | D1–D4, L1–L3 | First pass: sink capabilities and matching in place of the hard-coded kind table | Keeping the Drive-to-Rift and rows-to-Cosmos table and adding HTTP as a third column. A free-form capability language. The core parsing every sink response | designer, not reviewed |
| 2 | 2026-12-01 | draft | D5, Q8 | Q8 recorded: Check requires an explicit `target.type`; a missing type is exit 2 | Defaulting a missing type to `cosmos`, even as a temporary compatibility window | owner, Q8=always an error (exit 2, no Cosmos default) |
| 3 | 2026-12-01 | draft | D1–D7, Q9 | Replaced capabilities and needs with an Airbyte-style catalog of collections, `orbit discover`, a configured catalog in the job file, check against both sides, and per-collection state after ack. Ack stays inside each connector. Q9 withdrawn | Keeping capabilities and needs (t455u). Using Airbyte's name for the units (t457u). Hand-writing the catalog with no discover (t456u). Core-parsed acknowledgements. Cosmos or HTTP overwrite in this phase | owner, t455u (Airbyte-style, no capabilities or needs), t456u (discover and config shape), t457u (collections, collections) |
