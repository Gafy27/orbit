# What Cosmos gives a writer of API records

**Kind:** map
**Source:** [`../../phase-1/indexing/COSMOS_TABLE_API_READING.md`](../../phase-1/indexing/COSMOS_TABLE_API_READING.md) (Orbit, from `stage1-deploy`); `Gafy27/cosmos-sdk` `phases/phase-1/indexing/TABLE_API_SURFACE.md` (from `phase-12`, read-only survey, 2026-11-30)
**Concerns:** Phase 4 objective, mapping and keys (P4.2)
**Verdict axis:** live
**Status:** draft

**Question:** Which Cosmos Table API facts decide how API records are keyed, shaped and sent?

## Answer in plain language

Cosmos accepts rows as a JSON array posted to one table. Every row in one request must carry the same fields. A request holds at most 1,000 rows and 1 MB. A table declares its key and its write mode. In upsert mode a repeated row overwrites the stored row, so a replay changes nothing. [S]

Describe tells the writer the key columns, each column's type and nullability, the schema revision, and the limits. The writer sends the revision in a header, and Cosmos refuses a write built for an old schema. Errors carry a `retryable` value that tells the writer whether to resend. [S]

Orbit already relies on these facts for Postgres and S3. API records add two pressures. Their identifiers are strings such as UUIDs and URLs, and their rows can be large, because a crawled page or a Notion body is text of unbounded length. [I]

## Why it matters for this project

Keys must come from the API's own stable identity, or an upsert creates a second row. Row size has a hard ceiling of 1 MB per request, so a long page can be unsendable. Column names and types in the table decide whether Notion property names and long text fit, and those facts are not yet read. P4.2 D1 to D8 rest on this note. [I]

## How it works

Take a crawled page. Orbit builds a row with the page URL as key plus title, status code and markdown. The row joins others with the same fields. Orbit posts them in one request with the merge-duplicates preference and the key as conflict target. A second run posts the same URL with new markdown. Cosmos overwrites the stored row. [S]

## Key findings and evidence

- **Write limits.** At most 1,000 rows and 1 MB per request. All rows in an array share one field set. (Orbit `COSMOS_TABLE_API_READING.md`, section Write; `phase-12` survey.) [S]
- **Upsert.** The merge-duplicates preference with a conflict target on the declared key overwrites rows on repeat. (Same note, Write.) [S]
- **Describe.** Key, columns with type and nullability, write mode, operations, limits, schema revision. (`TABLE_API_SURFACE.md`, Key findings.) [S]
- **Table kinds.** Operational tables allow full operations. Keyed lake tables allow upsert. Append-only lake tables allow insert only, and a repeat key returns `key_exists`. (`TABLE_API_SURFACE.md`; Orbit P1.2 D1.) [S]
- **Errors.** Body fields `code`, `message`, `hint`, `retryable`, `retry_after_ms`. Stale schema answers 409. (Orbit reading note, Errors and retry.) [S]

## Limits and unknowns

Neither source records `path:line` anchors. Orbit's own note lists seven unverified items, including the shape of `columns`. Not checked for this phase, each a blocker in P4.2:

- Column types available for long text and for JSON values, and any maximum text length.
- Naming rules for columns, which decide whether a Notion property name can be a column name.
- Accepted formats for timestamps sent as ISO 8601 text.
- Maximum length of a key value, which decides whether a long URL can be a key.

## Research recommendation

**Recommendation:** adopt the existing Orbit sink as is. Add no Cosmos change. Treat the four unknowns above as blockers until one source read settles them.
**Considered:** adding a JSON payload column to every API table to avoid the column questions. It hides the fields users filter on, so it lost.
**Why / consequences:** reuse keeps API sources one more `Source` implementation. The cost is that row size and key length limits surface only at run time until the blockers close.

## Technical references

### Source documentation

- [Orbit Cosmos reading note](../../phase-1/indexing/COSMOS_TABLE_API_READING.md), draft 2026-11-27, not re-read at file and line.
- `TABLE_API_SURFACE.md` in the `Gafy27/cosmos-sdk` phases, draft 2026-11-30, from a read-only survey of `phase-12`.

### See also

- [P1.2 Cosmos client](../../phase-1/PHASE1_P1.2_COSMOS_SINK.md) for request packing and retries.
- [P2.3 Row mapping](../../phase-2/PHASE2_P2.3_SCHEMA_MAPPING.md) for renames and field-set groups.
