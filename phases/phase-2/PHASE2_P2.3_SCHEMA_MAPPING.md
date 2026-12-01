# P2.3: Row mapping (rename, CSV typing, key check)

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md) `/describe` and request packing; [P2.1](PHASE2_P2.1_POSTGRES_SOURCE.md), [P2.2](PHASE2_P2.2_S3_SOURCE.md) record shapes.
Research: [`../phase-1/indexing/COSMOS_TABLE_API_READING.md`](../phase-1/indexing/COSMOS_TABLE_API_READING.md) ("To verify" #7: shape of `columns`).

## Design explained

The mapper is a pure function of the record and the run's `/describe`: rename fields, drop fields the table does not have, make values JSON, check the key. Cosmos owns type validation; Orbit does not re-implement it. Rows are never padded, so a missing field is never turned into a `null` that overwrites data.

## Decisions

### D1 — Names

Same name by default; `mapping: { src: col }` renames. Fields that are not table columns are dropped, with one warning per run listing them. Case-sensitive. No `exclude` (Postgres selects `columns`), no `const`, no `strict`, no transform hooks. [pass 2]

### D2 — Values

- **Postgres:** `pg` is configured to return `timestamp`, `timestamptz`, `date`, `numeric` and `int8` as their Postgres text (no `Date`, no float, no precision loss). `json`/`jsonb` arrive parsed; `bytea` becomes base64; arrays stay arrays. Everything else is what `pg` returns.
- **JSONL:** sent as parsed.
- **CSV:** every value is a string, so it is typed by the `/describe` column type: integer/float → number (bad value = rejected row), boolean → `true/false` only, everything else stays a string; empty cell → `null`.
- No coercion matrix, no ±2^53 rule, no `source_timezone`. Whether Cosmos accepts strings for `bigint`/`numeric` columns is "To verify" #7; if it does not, that one rule is added here. [pass 2]

### D3 — Uniform keys: no padding

Rows keep only the fields they have. The mapper emits each batch as groups of rows sharing one exact field set (order kept within a group); P1.2 D2 sends each group as its own request(s). Padding with `null` is deleted: on an upsert it overwrites stored values the source never sent. Postgres rows all share one signature anyway; this only matters for sparse JSONL. [pass 2]

### D4 — Key check before send

A row with a missing or null key column is rejected locally (`missing_key`) so it cannot fail a whole chunk of good rows. Size limits are P1.2's check, not repeated here. On `stale_schema` the run fails (P1.2 D4) and the next run maps against the new `/describe`; nothing else lives here. [pass 2]

## Acceptance

- A Postgres row with `timestamptz` (microseconds), `numeric(20,4)`, `int8`, `jsonb`, `bytea` arrives with no precision lost.
- A JSONL batch where half the lines lack `discount` produces two signatures, and an upsert leaves existing `discount` values untouched.
- A CSV row with `qty=abc` for an integer column is rejected; the rest of its batch is sent.
- A row with a null key is rejected as `missing_key`; the rest of its batch is sent.

## Open questions

None of its own; depends on "To verify" #7 in Phase 1 research.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D5 | First pass. | Free-form JS transform hooks. | — (requested by Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D4 | Roast. Fixed: `pad` policy (null-overwrite data loss on upsert), JS `Date`/float precision loss on timestamps and numerics. Deleted: the coercion matrix, ±2^53 number switching, `source_timezone`, `exclude`/`const`/`strict`, duplicate byte-size check, the separate re-map decision, the `keys: pad|group` knob. Closed Q1 (no padding) and Q2 (strings). | `pad` as an option at all. | — (roast requested by Gabriel, chat t423u) |
