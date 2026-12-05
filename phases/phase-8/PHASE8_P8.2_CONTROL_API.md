# P8.2 Control API

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.1, P8.4. Feeds: P8.3, P8.5.

## Design explained

`orbit api` is a stateless HTTP server (Node, no framework beyond what `src/connect.ts` already uses unless Q-framework says otherwise). It serves the control surface for operators and host applications, and the hosted connect pages (P8.5). Every request authenticates with an API key; the key fixes the tenant.

## Decisions

### D1 — Resources and routes (`/v1`)

| Resource | Routes |
|---|---|
| secrets | `PUT /secrets/{name}` (write-only), `GET /secrets` (names, versions, never values), `DELETE /secrets/{name}` |
| connections | `PUT /connections/{name}`, `GET /connections`, `GET /connections/{name}`, `DELETE`, `POST /connections/{name}/check` (read-only check, P1.1) |
| jobs | `PUT /jobs/{name}`, `GET /jobs`, `GET /jobs/{name}`, `DELETE`, `POST /jobs/{name}/plan` (validate and dry-run, nothing written), `POST /jobs/{name}/runs` (start now), `POST /jobs/{name}/reset` |
| runs | `GET /runs?job=&status=`, `GET /runs/{id}`, `GET /runs/{id}/events` (paged, `?follow=1` as server-sent events), `POST /runs/{id}/cancel` |
| catalog | `GET /connections/{name}/discover` (the P7.2 catalog) |
| accounts | `GET /accounts?owner=`, `GET /accounts/{id}`, `POST /accounts/{id}/pause`, `/resume`, `DELETE` (revokes at the provider, P6.7 D9) |
| apply | `POST /apply` takes a manifest (P8.3 D2) and returns a per-resource plan or result |
| health | `GET /healthz`, `GET /readyz` (database reachable and schema version right), no auth |

`PUT` is create-or-replace and takes `If-Match: <version>` for optimistic concurrency; a stale version returns 412. A body that fails validation returns 422 with the zod issues, with secret values never echoed.

### D2 — API keys and scopes

Keys look like `orb_<prefix>_<secret>`. Stored as a SHA-256 hash with the prefix for lookup. Scopes: `admin` (everything in the tenant), `apply` (secrets, connections, jobs, runs), `read` (GET only), `connect` (create connect tokens and read accounts of an owner; P8.5, the scope a host application's backend gets). The first admin key is created by `orbit migrate --bootstrap-tenant NAME`, which prints it once. Key rotation: create the new key, switch, revoke the old one.

### D3 — Errors, pagination, idempotency

Errors are `{ "error": { "code", "message", "details" } }` with stable codes. Lists use keyset pagination (`limit`, `cursor`). `POST` routes that start work accept `Idempotency-Key`; the service stores the key with the response for 24 hours.

### D4 — Rate limits and size caps

Per key token bucket in memory per task (good enough for v1; Q: a shared limiter later). Body cap 1 MiB for manifests. Secret value cap 16 KiB.

### D5 — Audit

Every write by a key inserts `audit_events(tenant_id, key_id, action, resource, at)`. No values.

### D6 — OpenAPI

The routes are described by one OpenAPI 3.1 document generated from the zod schemas and served at `/v1/openapi.json`. The CLI and a future SDK are generated or checked against it.

## Open points

- Choice of HTTP framework (Hono or Fastify) versus bare `node:http`; the tradeoff is validation and routing code versus a dependency. Leaning Hono, since it runs on Node 20+ and keeps the TypeScript-stripping start-up.
