# What `cosmos-table-api` gives a batch writer

Status: **DRAFT** (2026-11-27). Research note, not a decision.

Source: `juanbrain/cosmos_engine`, branch `stage1-deploy`, read-only, via the cloud-agent run "Inspect cosmos_engine REST API (stage1-deploy)" (2026-11-26). Claims below are as reported by that run. They have **not** been re-read at file:line here; the "To verify" list names what must be before P1.2 goes BINDING. There is no TypeScript client in that repo today.

## Service

| Item | Value |
|------|-------|
| Service | `cosmos-table-api` |
| Default address | `http://127.0.0.1:8080` |
| Stage 1 auth | `COSMOS_AUTH_MODE=off` by default |
| Auth header when on | `Cosmos-Token` |

## Discovery

- `GET /v1/orgs/{org}/tables` lists tables.
- `GET /v1/orgs/{org}/tables/{table}/describe` returns: `kind` (`operational` | `lake`), `write_mode` (`upsert` | `append_only`), `key` (column list), `columns`, `schema_revision` (int), `operations` (what the table allows), `limits.max_body_rows`.

## Write

- `POST /v1/orgs/{org}/tables/{table}` with one JSON object or a JSON array of objects.
- Default limits: 1 MB body, 1,000 rows. **Every object in one array must have exactly the same keys.**
- Headers:
  - `Prefer: resolution=merge-duplicates` to upsert, with `on_conflict=<key_cols>` matching the declared key;
  - `Prefer: return=minimal` (default) or `return=representation`;
  - `Cosmos-Schema-Revision: <int>`: the write is checked against this revision;
  - `Idempotency-Key`: 1–128 chars of `[A-Za-z0-9._:-]`.

## Operational vs lake

| | `operational` | `lake` |
|---|---|---|
| `Idempotency-Key` | supported | rejected: 501 `not_supported` |
| Success status | 201 / 200 / 204 | always 200 |
| Body on success | per `Prefer: return` | per-row array `{ index, status, retryable, hint }`, status such as `appended`, `key_exists` |

## Errors and retry

- Body: `{ code, message, details, hint, retryable, retry_after_ms }`, `retryable` ∈ `yes` | `with_care` | `not_as_sent` | `no`.
- 503 carries `Retry-After` (and `retry_after_ms`).
- 409 `stale_schema`: the sent `Cosmos-Schema-Revision` is old; refresh `/describe`.
- 504 `outcome_unknown`: the write may or may not have happened. Operational: re-send with the same `Idempotency-Key`. Lake: handle with care (no idempotency key).

## To verify (before P1.2 BINDING)

1. Is `on_conflict` a query parameter (PostgREST style) or part of `Prefer`? Spelling for multi-column keys.
2. Exact byte limit (1,000,000 or 1,048,576) and whether `/describe` exposes it (only `max_body_rows` was reported). Orbit defaults to 1,000,000, safe for both.
3. Full list of lake per-row `status` values and which are retryable.
4. Which `kind` / `write_mode` / `key` combinations exist in practice (lake + upsert? operational + append-only?). P1.2 D1 only supports upsert tables and keyed lake append-only.
5. Status and `code` for a body over the row or byte limit.
6. Shape of `columns` (names, types, nullability) — P2.3 maps against it.
7. Is `Cosmos-Schema-Revision` required or optional?
