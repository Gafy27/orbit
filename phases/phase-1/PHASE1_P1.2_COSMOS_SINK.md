# P1.2: Cosmos client

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P1.1](PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md).
Research: [`indexing/COSMOS_TABLE_API_READING.md`](indexing/COSMOS_TABLE_API_READING.md) ("To verify" list open).

## Design explained

At the start of a run Orbit calls `/describe` once and refuses any table where re-sending a row could create a duplicate. That one rule is the whole reliability story: since every supported table makes a replay harmless, Orbit can retry and re-run freely and needs no idempotency keys, no request hashing and no dedupe bookkeeping. Each batch is cut into requests that fit the row and byte limits and posted one after another.

## Decisions

### D1 — `/describe` once; only replay-safe tables

`check` and `run` call `GET .../describe` and accept the table only if:

- `write_mode: upsert` (operational or lake) — a replay overwrites the same row; or
- `kind: lake`, `write_mode: append_only`, with a non-empty `key` — a replay comes back `key_exists`.

Anything else (no write operation, unkeyed append-only, operational append-only) fails with exit 1 and says why. Supporting those needs real idempotency and is out of scope for v1.

### D2 — Requests: rows and bytes, nothing else

- Rows come from the mapper (P2.3 D3) as groups, each group sharing one exact field set. Rows are never padded with `null` (that would overwrite stored values on upsert). Each group is sent as its own request(s); the client asserts every request has uniform keys.
- Within a batch, rows are de-duplicated by `key`, last one wins (upsert arrays cannot hit one key twice).
- Within a group, pack rows in order into a request until `limits.max_body_rows` rows or `max_body_bytes` (config, default 1,000,000) of the exact serialized body. A single row over the byte limit fails the run.
- Requests are sent one at a time, in order. No parallel chunks.

### D3 — Headers

| Header | When |
|--------|------|
| `Content-Type: application/json` | always |
| `Cosmos-Schema-Revision: <rev from /describe>` | always |
| `Prefer: resolution=merge-duplicates,return=minimal` + `on_conflict=<describe key>` | `write_mode: upsert` |
| `Prefer: return=minimal` | otherwise |
| `Cosmos-Token: <value of token_env>` | only if `token_env` is set |

No `Idempotency-Key`: D1 makes it unnecessary, and lake tables reject it anyway.

### D4 — Responses and retries

- **2xx operational:** request done.
- **200 lake:** read the per-row array. `appended` and `key_exists` are done. Rows marked retryable are re-sent (only those rows) under the same retry budget. Any other row is a rejected row (D5).
- **Errors**, by the body's `retryable`:
  - `yes`, `with_care` (incl. 504 `outcome_unknown`), network error or timeout: retry the same request — safe because of D1.
  - 409 `stale_schema`: fail the run (exit 1), log `code`, `message`, `hint` and the cursor. The next run re-describes; Orbit does not re-map mid-run.
  - Other `not_as_sent` and `no`: the request's rows are rejected rows (D5).
- Back-off: `Retry-After` / `retry_after_ms` if present, else exponential with full jitter from 500 ms, cap 30 s, 5 tries, then fail the run.

### D5 — Rejected rows

Rejected rows are handled by [P3.1 D3](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md): by default (`max_rejects_per_run: 0`) the first reject fails the run with exit 1 and the checkpoint stays before that batch.

## Acceptance (against a local `cosmos-table-api`)

- 2,500 rows into an operational upsert table: 3 POSTs; running the same batch again leaves the table unchanged.
- Keyed lake append-only table: re-sending a batch returns only `key_exists`; summary reports 0 new rows.
- `orbit check` on an unkeyed lake append-only table exits 1 with "not replay-safe".
- A 503 with `Retry-After: 2` is retried after ≥ 2 s.
- Bumping the table schema mid-run: next request gets `stale_schema`, the run exits 1 with the checkpoint at the last acknowledged batch.

## Open questions

- **Q1.** Is refusing unkeyed append-only tables in v1 acceptable, or is there a real target table like that today?

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D7 | First pass, from the `stage1-deploy` reading. | D4: random UUID keys. D5: retry by HTTP status alone. | — (Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D5 | Roast: only replay-safe tables, so the sha256 `Idempotency-Key` scheme is deleted (it was broken: body hash + cursor-derived batch id changes when source rows change, so a crash replay never matched). Parallel chunks (and the within-batch reorder guard) cut; key-signature grouping moved to P2.3 (no `null` padding; one request set per field-set group); 5 % byte margin, chunk-halving on size errors, auto re-describe/re-map on `stale_schema`, `AuthProvider` interface, `return=representation` question all cut. Old Q1–Q4 resolved or dropped. | Keeping parallelism "for speed" (1,000-row requests sent serially are not the bottleneck for a cron syncer). | — (Gabriel, chat t423u) |
