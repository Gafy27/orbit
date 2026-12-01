# P2.1: PostgreSQL batch source

Status: **DRAFT** (pass 2, roasted 2026-11-27). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) `Source`; [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) checkpoint-after-ack.
Research: [`indexing/SOURCE_LIBRARIES.md`](indexing/SOURCE_LIBRARIES.md).

## Design explained

The source reads one table or view in pages ordered by a watermark column and the key, e.g. `(updated_at, id)`. Each page is one short query for the next N rows after the last cursor. Phase 1 saves the cursor after Cosmos acks the batch, so the next run reads only rows changed since. Joins and filters go in a view, not in Orbit config. One connection, DSN from one env var, TLS exactly as the DSN says.

## Decisions

### D1 — Incremental keyset (default)

```sql
SELECT <cols>, <w>::text AS __orbit_w FROM <table>
WHERE (<w>, <k>) > ($1::<w_type>, $2) AND <w> <= $cutoff
ORDER BY <w>, <k> LIMIT $batch
```

- Config: `table` (table or view), `columns` (default all), `watermark`, `key` (one or more columns, compared as a row value). Identifiers quoted by the driver; values are bind parameters.
- `<w>` is a `timestamptz`/`timestamp` or an increasing `bigint` (then `lag` does not apply and `$cutoff` is `max(<w>)` read once at run start). `<w>` must be `NOT NULL`. Rows with a null watermark are never read; `orbit check` fails if the column is nullable.
- **Cursor `{ w, k }` uses the database's own text for `w`** (`__orbit_w`), never a JS `Date`. `Date` drops microseconds; a truncated cursor makes the next page re-match rows of the same millisecond and can loop forever on a page full of them. `k` values are strings for `bigint`.
- `$cutoff = now() - lag` is computed **once at run start** (`lag` default 30 s, DB clock only, no host clock). A run therefore ends even on a table that never stops changing.
- What the lag does and does not do: `updated_at = now()` is the transaction start, so a transaction that commits after the cutoff passes with an older `updated_at` would be skipped. The lag covers transactions shorter than `lag`; longer ones can still be skipped. If that matters, raise `lag` or use full mode. No `overlap` knob. [pass 2]

### D2 — Full mode

For a source without a trustworthy watermark: keyset on `key` only, re-reading the whole table every run and relying on upsert. Unkeyed append-only targets are already refused by [P1.2 D1](../phase-1/PHASE1_P1.2_COSMOS_SINK.md); on a keyed append-only lake table, full mode only adds new keys (rows return `key_exists`, changes are not applied). [pass 2]

### D3 — Connection

- `dsn_env` names the env var (default `SOURCE_DATABASE_URL`). The DSN goes to `pg` unchanged: Orbit adds no TLS policy of its own. Local Docker uses `sslmode=disable`, cloud uses `sslmode=require` / `verify-full` with `sslrootcert=` in the DSN. (See the `pg` sslmode note in research.)
- One client, queries run one after another. `application_name=orbit/<job>`, `statement_timeout` 60 s.
- Least privilege is the operator's job and is documented, not probed:

```sql
CREATE ROLE orbit_reader LOGIN PASSWORD '…';
GRANT USAGE ON SCHEMA public TO orbit_reader;
GRANT SELECT ON public.orders TO orbit_reader;
```

[pass 2]

### D4 — Not in v1

Hard deletes (need CDC; out of scope, see [Phase 3](../phase-3/README.md)); soft deletes flow as an ordinary column. Custom SQL sources (use a view). RDS IAM tokens (add when an RDS source exists: it is a `password` callback, no design change). [pass 2]

## Acceptance

- 1,000,000-row table with an index on `(updated_at, id)`: flat memory; a second run with no changes reads 0 rows.
- Update 10 rows and insert 5: the next run sends exactly those 15.
- 20,000 rows sharing one `updated_at` microsecond-precision value, batch 5,000: the run reads each exactly once and terminates.
- A writer inserting continuously during a run does not keep the run alive past its cutoff.
- Wrong password → exit 1 (class in the log line); no DSN in any log line.

## Open questions

- **Q1.** Do the real source tables have `updated_at` set by a trigger on every update? If not, full mode or add a trigger.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-27 | draft | D1–D7 | First pass. | `OFFSET` paging; one long `pg-cursor` transaction. | — (requested by Gabriel, chat t418u) |
| 2 | 2026-11-27 | draft | D1–D4 | Roast. Fixed: cursor timestamp truncation (infinite-loop risk), per-query `now()` cutoff (run never ends on hot tables), nullable watermark silently skipped, forced `verify-full` breaking local/Docker Postgres. Deleted: `overlap`, `PG*` fallback, `ssl_ca_file`, pool, `EXPLAIN` index check, write-privilege probe, RDS IAM (deferred), `where`/custom SQL (use a view). Closed Q2 (views) and Q3 (no deletes in v1). | — | — (roast requested by Gabriel, chat t423u) |
