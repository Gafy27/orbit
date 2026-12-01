# P4.2 Record mapping and keys: API records into Cosmos tables

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q5 open; blockers B-1 to B-4 open. D4 is the proposal until Q5 is answered.
Depends on: [P4.1](PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md), [P2.3](../phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).
Research: [Cosmos for API sources](indexing/COSMOS_FOR_API_SOURCES.md).

## Design explained

An API record becomes one Cosmos row. The connector extracts the record's fields and names its key. The mapper from P2.3 renames and drops fields, and P1.2 packs the rows into requests. This unit decides three things the Postgres and S3 sources never had to: which API value is the key, how nested values become columns, and what happens to rows that change or disappear at the source. [pass 1]

Take a crawled page at `https://example.com/pricing`. The row's key is that URL. Its columns are the title, the status code, the markdown and a hash of the markdown. A second crawl returns the same URL with new markdown. The upsert overwrites the stored row, so the table always holds one row per URL. Take a Notion task. The row's key is the page id, which never changes when a title is edited, so an edit updates one row. [pass 1]

The design keeps three promises. Keys come only from the API's own stable identity, so a re-send never creates a second row ([D2](#d2--the-key-is-the-apis-own-stable-identity)). Orbit adds no value of its own to a row, so a re-send changes nothing ([D5](#d5--orbit-adds-no-host-generated-values)). Rows that cannot fit a request are rejected openly, never cut ([D7](#d7--a-row-over-the-size-limit-is-a-rejected-row)). The cost is that some API data, such as raw nested JSON, has no column until Cosmos column types are known (B-1). [pass 1]

## Context and scope

[P2.3](../phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md) renames fields, drops unknown ones with a warning, groups rows by exact field set, and rejects rows with a missing key. [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md) accepts only replay-safe tables. This unit adds rules for API records on top and amends two lines of those drafts, named in D4 and D7. Orbit never creates or alters a Cosmos table (Phase 1 boundary), so each connector spec lists a reference column set that an operator creates.

## Goals and non-goals

**Goals**

- **G1 —** Re-sending any batch leaves the Cosmos table unchanged. [pass 1]
- **G2 —** A record always maps to the same key, run after run. [pass 1]
- **G3 —** A missing column or an oversize row is reported, never hidden. [pass 1]

**Non-goals**

- Propagating deletes. Phase 3 lists hard deletes as out of scope.
- Storing the raw API payload. It waits on B-1.
- Creating the Cosmos table or its columns.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Connector (P4.3, P4.4) | Which API field is the key and each column's source field | Flat records plus a declared key | P4.1 D2 |
| Mapper (P2.3) | Renames, value typing, field-set groups | Rows ready for P1.2 | `/describe` columns |
| `orbit check` and run start | The key and column comparison against `/describe` | A clear failure before any send | P1.2 D1 |

## Decisions and rationale

### D1 — One table per record kind, one job per table

A job writes to one Cosmos table. Pages from a crawl go to a pages table. Rows from one Notion data source go to one table for that data source. Records of different kinds never share a table. [pass 1]

### D2 — The key is the API's own stable identity

The key comes only from a value the API itself gives the record and does not change when the record changes.

| Connector | Record | Key column | Source of the key | Why it is stable |
|-----------|--------|------------|-------------------|------------------|
| Firecrawl crawl or scrape | A page | `source_url` | The page's `sourceURL` metadata, exactly as returned | The same discovered link returns the same string each run |
| Firecrawl map | A URL | `url` | The returned link, exactly as returned | Same as above |
| Notion | A page | `page_id` | The page's `id` | A UUID that never changes |

Orbit does not normalize URLs. Firecrawl's own scope options, such as `ignoreQueryParameters`, decide which URLs exist. A connector never uses a content hash, a scrape id or a job id as a key, because each changes between runs and would add a second row. `orbit check` fails when the connector's key columns differ from the table's declared key, and a record without its key is a rejected row (P2.3 D4). [pass 1]

### D3 — Records are flat

A connector emits only text, numbers, booleans, timestamps as the API's own ISO 8601 text, and arrays of those. It flattens nested values itself: a Notion rich text becomes its plain text, a select becomes its name. A value with no flat form is left out and counted in the run's warning. Nested objects are not sent until Cosmos column types are known (B-1). [pass 1]

### D4 — Mutating records need an upsert table

An API record changes over time, so a table that never applies changes would keep the first version forever. API sources therefore accept only tables with `write_mode: upsert`, operational or lake. A keyed append-only lake table fails `orbit check`. This is stricter than [P1.2 D1](../phase-1/PHASE1_P1.2_COSMOS_SINK.md). Gate Q5 is open. [pass 1]

### D5 — Orbit adds no host-generated values

Orbit sends only values the API gave, plus values computed from them such as a content hash. It adds no run time, sync time or run id to a row. A re-send then carries identical values, which keeps P1.3's promise that a replay changes nothing. A fetch time appears only if the API supplies one (B-3). [pass 1]

### D6 — Deletes are not propagated; soft deletes are columns

A record that disappears at the source stays in Cosmos. Where the API marks removal on the record itself, such as a trashed Notion page, that mark is an ordinary column (see P4.4 Q4). This follows [P2.1 D4](../phase-2/PHASE2_P2.1_POSTGRES_SOURCE.md). [pass 1]

### D7 — A row over the size limit is a rejected row

A row whose encoded size exceeds the request byte limit is a rejected row with reason `row_too_large`, handled by [P3.1 D3](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md). It is never truncated. By default the first reject stops the run, because `max_rejects_per_run` is 0. This amends [P1.2 D2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md), which fails the run on one such row. [pass 1]

### D8 — A mapped column must exist

Every column a job maps must appear in `/describe`. A missing column fails `orbit check` and the start of a run with exit code 1, before any send. This replaces the silent drop of [P2.3 D1](../phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md) for fields the job asked for. Fields the connector emits but the job did not map are still dropped with one warning. [pass 1]

## Invariants

- **L1 —** For one API record, the key written to Cosmos is the same in every run. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q5 | Require upsert tables (proposed) or also accept keyed append-only lake tables | Owner has not picked | D4 | Owner gate: A upsert only, simple and changes always apply; B also keyed append-only, which freezes the first version of each row |
| B-1 | Cosmos has column types for long text and JSON, and no short text limit | Neither Cosmos note records column types | D3, P4.3 and P4.4 column sets | `phase-12` source read of column types and limits |
| B-2 | A long URL fits a key value | Key length limit not recorded | D2 | Same source read |
| B-3 | Firecrawl results carry a per-page fetch time | The sample metadata shows none | D5 | A recorded crawl result |
| B-4 | Column naming rules accept names derived from API fields | Not recorded | D8, P4.4 property mapping | Same source read |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D8, L1, Q5, B-1 to B-4 | First pass: keys, flat records and failure rules for API records | D1: one generic records table with a payload column, which hides filterable fields and mixes key spaces. D2: content hash or scrape id as key, which creates a new row per change. D3: raw nested JSON column, blocked on B-1. D5: a sync-time column, which makes a replay change stored values. D7: truncating long text, which loses data silently | owner, t437u and t438u (scope); D1–D8 proposed by designer, not reviewed; Q5 open |
