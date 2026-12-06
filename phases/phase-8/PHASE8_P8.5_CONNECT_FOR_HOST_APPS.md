# P8.5 Connect for host applications (the Pipedream-style flow)

Status: IMPLEMENTED in pass 3 (2026-12-06), not reviewed. D1–D6 are built; D7 is a launch gate and has no code. No D is BINDING.
Depends on: P8.1, P8.2, P8.4, P6.7, P6.8, P6.9. Amends P6.8 (the connect flow is now reached by a connect token).

## Implementation notes (pass 3)

Code: `src/host.ts` (the whole host flow), routes in `src/control_api.ts`, store methods in `src/service_pg.ts`, migration step 4 in `src/service_schema.ts`. Tests: `test/host.test.ts` (rules, no database) and `test/host_pg.test.ts` (the whole flow against Postgres; set `ORBIT_SERVICE_TEST_DSN`).

- **Routes.** `POST /v1/connect/tokens`; `GET /connect/{token}` and `GET /connect/callback` (no key; the token and the browser cookie are the only inputs); `POST|GET /v1/syncs`, `GET|DELETE /v1/syncs/{name}`; `GET /v1/accounts?owner=`, `GET|DELETE /v1/accounts/{account}`, `DELETE /v1/accounts?owner=`; `PUT /v1/tenant` (return origins and the webhook). A `connect` key reaches the connect routes; an admin key reaches all of them.
- **A sync** is a job with `owner` set. Its source is a connection named `<sync>_source` that holds the account, because a job names connections (P8.4 D1). Both documents go through the manifest's own checks, so a sync accepts what `orbit apply` accepts. The sync id is the job name.
- **Events.** Only `account.deleted` is emitted in v1. `account.dead` and `sync.*` need the worker (P8.6). Each event is validated against its own zod shape. The event row and the account row are written in one statement.
- **Delivery.** A 30-second base backoff doubles to a 1-hour cap. A delivery is kept for 24 hours and then marked `abandoned_at`. A send leases its row for a minute so two senders do not both send it.
- **Revoke.** Google's revoke endpoint is wired. Notion documents none, so its delete removes the row and reports `provider: not_supported`. A provider that cannot confirm a revoke stops the delete, so the call can be repeated.
- **Not built.** `Idempotency-Key` on `POST /v1/syncs`. The connector minimum-interval floor (D4). Brokered consent (P8.7 handles that; a brokered integration is refused here).
- **Kept.** `src/connect.ts` (the P6.8 file-mode listener) is still used by `orbit` and its tests. The token exchange is shared: `grant.ts` `exchangeCode` serves both the file mode and the hosted callback.
- **Config.** `ORBIT_PUBLIC_URL` (https, or loopback for development) is needed for the hosted pages.

## Design explained

Cosmos is a tenant. Its backend holds a `connect`-scoped Orbit API key. When a Cosmos user clicks "Connect Google Drive", the backend asks Orbit for a short-lived connect token for that user. The browser goes to an Orbit-hosted consent page, and Orbit stores the grant as an account owned by that Cosmos user. Cosmos then creates a sync from that account. Cosmos never sees a provider token, and Orbit never sees Cosmos's user table.

```text
1  Cosmos backend ──POST /v1/connect/tokens {owner:"user_7", integration:"gdrive", redirect_to}──► Orbit
2  Orbit ──► { token, connect_url, expires_at }          (token valid 15 min, one use)
3  Cosmos frontend opens connect_url ──► Orbit hosted page ──► Google consent ──► Orbit callback
4  Orbit stores account acct_x (tenant=Cosmos, owner=user_7) and redirects to redirect_to?account=acct_x
5  Cosmos backend ──POST /v1/syncs {owner:"user_7", account:"acct_x", source:{...}, destination:"cosmos_prod", schedule}──► Orbit
6  Workers run it; Cosmos gets webhooks (account.dead, sync.completed, sync.failed) and may GET /v1/syncs/{id}
```

## Decisions

### D1 — Owner is chosen by the host, never by the browser

The host's backend fixes the owner in step 1 and the token binds it. The browser carries only the token. The token is single-use, expires in 15 minutes, is stored hashed, and is bound to one integration and to a `redirect_to` origin from the tenant's `allowed_redirects`. This is P6.7 D1, enforced by construction.

### D2 — Hosted pages and the callback

The connect pages and the provider callback run in `orbit api` under `/connect/*`. They reuse `src/connect.ts` and `src/grant.ts` (PKCE, state, nonce). Each attempt is a `connect_attempts` row. The consent screen shows the operator's OAuth client. Per-tenant branding is out of v1 (P8.4 D6).

### D3 — A sync is a job with an owner

`POST /v1/syncs` takes `{ owner, account, source selection, destination, schedule }`. `destination` names a destination connection the host defined once with `apply`. The service creates a job with `owner` set, whose source is the account. The destination writes rows as the source gives them. Orbit does not add the owner to rows. A host that needs the owner in its own table puts that column in its own table design. There is no mapping or templating field for this.

### D4 — Limits

No per-owner or per-tenant limits in v1 (Q6). A sync's schedule cannot be shorter than its connector's minimum interval (P6, P7).

### D5 — Webhooks to the host

`tenants.webhook_url` and a signing secret held as a secret reference. Events: `account.dead`, `account.deleted`, `sync.completed`, `sync.failed`. Payloads carry ids and statuses only: no tokens, no data. Each delivery is signed as `Orbit-Signature: t=...,v1=HMAC_SHA256(secret, t.body)`. Failed deliveries are retried with backoff for 24 hours. State is in `webhook_deliveries`. Events come from `account_events` and from run records.

### D6 — Disconnect and delete

`DELETE /v1/accounts/{id}` revokes the grant at the provider, removes the row, and disables every sync that used it, with reason `account_deleted`. `DELETE /v1/accounts?owner=user_7` does the same for all of that owner's accounts. Data already written to the destination stays (P6.7 Q17).

### D7 — Providers

The launch list is Q5. Google Drive and Gmail need Google's app verification (P6.9) before end users can consent. That gates the launch, not this design.
