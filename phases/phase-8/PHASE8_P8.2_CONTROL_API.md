# P8.2 Control API

Status: DONE (pass 2, 2026-12-06). Not reviewed. No D is BINDING.
Depends on: P8.1, P8.4. Feeds: P8.3, P8.5.

## Design explained

`orbit api` is a stateless HTTP server on bare `node:http`, the same as `src/connect.ts` and `src/grant.ts`. No framework, no new dependency. It serves operators, host applications and the hosted connect pages (P8.5). Every request authenticates with an API key, and the key fixes the tenant.

## Decisions

### D1 — Routes (`/v1`)

There are two write paths and no more: `POST /v1/apply` for declarative resources, and `PUT /v1/secrets/{name}` for secret values (a manifest never carries a secret, P8.3 D3). `PUT /v1/integrations/{name}` is kept because P8.7 D5 uses it; it takes one manifest document and does what apply does for that document. Everything else is a read, a delete, or an action.

| Area | Routes |
|---|---|
| apply | `POST /v1/apply`: manifest in, per-resource result out. `?dry_run=true` plans and writes nothing. |
| secrets | `PUT /v1/secrets/{name}` (write-only), `GET /v1/secrets` (names and times, never values), `DELETE /v1/secrets/{name}` |
| connections, integrations, jobs | `GET` list and `GET /{name}`; `DELETE /{name}`; `POST /v1/connections/{name}/check` (read-only, P1.1); `POST /v1/jobs/{name}/runs` (start now); `POST /v1/jobs/{name}/reset` |
| runs | `GET /v1/runs?job=`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/events?after={seq}`, `POST /v1/runs/{id}/cancel` |
| accounts | `GET /v1/accounts?owner=`, `GET /v1/accounts/{id}`, `GET /v1/accounts/{id}/discover`, `DELETE /v1/accounts/{id}`, `DELETE /v1/accounts?owner=` (P8.5 D6), `POST /v1/accounts/link` (P8.7 D4) |
| discover | `GET /v1/connections/{name}/discover` and `GET /v1/accounts/{id}/discover`: the P7.2 catalog, one handler |
| syncs | `POST /v1/syncs`, `GET /v1/syncs?owner=`, `GET /v1/syncs/{id}`, `DELETE /v1/syncs/{id}`. A sync is a job with an `owner` (P8.5 D3); there is no separate resource. |
| connect | `POST /v1/connect/tokens` (P8.5 D1); `/connect/*` and the provider callback (P8.5 D2), without `/v1` |
| health | `GET /healthz` (process up); `GET /readyz` (database reachable, schema not older than the build, P8.1 D6). No auth. |

A body that fails validation returns 422 with the zod issues. Secret values are never echoed.

### D2 — API keys and scopes

Keys look like `orb_<prefix>_<secret>`, stored as a SHA-256 hash with the prefix for lookup. Two scopes:

- `admin`: everything in the tenant, including secrets and apply.
- `connect`: connect tokens, syncs and accounts. No secrets, no apply. This is the scope a host backend gets.

The first admin key is printed once by `orbit migrate --bootstrap-tenant NAME`. Rotation: create the new key, switch, revoke the old one.

### D3 — Errors, lists, idempotency

Errors are `{ "error": { "code", "message" } }` with stable codes. Lists take `limit` (default 50, max 200) and return newest first. There is no cursor in v1. `POST /v1/syncs` accepts `Idempotency-Key` for 24 hours, because a host retry must not create a second sync. Nothing else needs it: apply is idempotent by `spec_hash` (P8.3 D4).

### D4 — Size caps

Request body 1 MiB. Secret value 16 KiB. There is no rate limit in v1. If one is needed it goes on the load balancer. A limiter inside each task is not a limit when there are two tasks.

### D5 — Audit

Each write logs one structured line: key id, route, resource name. Never a value. There is no audit table in v1.
