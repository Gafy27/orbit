# P8.5 Connect for host applications (the Pipedream-style flow)

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.1, P8.2, P8.4, P6.7, P6.8, P6.9. Amends P6.8 (the connect flow is now reached by a connect token).

## Design explained

Cosmos is a tenant. Cosmos's backend holds a `connect`-scoped Orbit API key. When a Cosmos user clicks "Connect Google Drive", the backend asks Orbit for a short-lived connect token for that user, hands the token or the returned URL to the browser, the user consents on an Orbit-hosted page, and Orbit stores the grant as an account owned by that Cosmos user. Cosmos then asks Orbit to start a sync from that account into Cosmos. Cosmos never sees a provider token, and Orbit never sees Cosmos's user table.

```text
1  Cosmos backend ──POST /v1/connect/tokens {owner:"user_7", integration:"gdrive", redirect_to}──► Orbit
2  Orbit ──► { token, connect_url, expires_at }          (token valid 15 min, one use)
3  Cosmos frontend opens connect_url ──► Orbit hosted page ──► Google consent ──► Orbit callback
4  Orbit stores account acct_x (tenant=Cosmos, owner=user_7) and redirects to redirect_to?account=acct_x
5  Cosmos backend ──POST /v1/syncs {account:"acct_x", source:{folder_id}, destination:"cosmos_prod", ...}──► Orbit
6  Workers run it; Cosmos receives webhooks (account.dead, sync.completed, sync.failed) and may poll /v1/syncs/{id}
```

## Decisions

### D1 — Owner is chosen by the host, never by the browser

The owner string is fixed in step 1 by the host's backend and bound to the token. The browser carries only the token, which is single-use, expires in 15 minutes, is stored hashed, and is bound to one integration and one `redirect_to` origin from the tenant's allow-list (`tenants.allowed_redirects`). (This is P6.7 D1 enforced by construction.)

### D2 — Hosted pages and the callback

The connect pages and the provider callback are served by `orbit api` on a public host, separate from the control routes by path (`/connect/*`) so that the load balancer can route and rate-limit them differently. They reuse `src/connect.ts` and `src/grant.ts` (PKCE, state, nonce); the attempt row is `connect_attempts`. The consent screen shows the tenant's display name and logo (`tenants.branding`) when the integration is the tenant's own OAuth client.

### D3 — Syncs: what a host creates

A **sync** is a job with a simpler contract, created per user. `POST /v1/syncs` takes `{ owner, account, source: { type-specific selection }, destination, schedule }`, where `destination` names a tenant-level destination connection (the host's Cosmos target; the host defines it once, with its secret, using an `apply` key). The service expands it into a job named `sync_<id>` whose source connection is derived from the account, with the owner stored on it. Hosts list and filter syncs by `owner`; an end user's data is separated by the host's destination, not by Orbit (Orbit writes what the destination connection tells it to; the destination may take the owner as a path or row value through a mapping field, `{{owner}}`, resolved as a literal, not a template language, P7.6).

### D4 — Limits per sync and per owner

A sync inherits the minimum schedule floor of its connector (Drive 60 s, Gmail 60 s). Per tenant, `limits.max_syncs_per_owner` and `limits.max_accounts_per_owner` have conservative defaults, enforced at create (Q6).

### D5 — Webhooks to the host

`tenants.webhooks` holds a URL and a signing secret (a stored secret). Events: `account.connected`, `account.dead`, `account.deleted`, `sync.completed`, `sync.failed`, `sync.paused`. Each delivery is signed (`Orbit-Signature: t=...,v1=HMAC_SHA256(secret, t.body)`), carries ids and statuses only (no tokens, no data), is retried with backoff for 24 hours, and is recorded in `webhook_deliveries`. The vault's `account_events` table is the outbox.

### D6 — Disconnect and delete

`DELETE /v1/accounts/{id}` revokes the grant at the provider, removes the row, and pauses every sync that used it with reason `account_deleted` (the host may delete them). A host deleting its own user calls `DELETE /v1/accounts?owner=user_7`, which does the same for all of that owner's accounts. Data already written to the destination stays (P6.7 Q17).

### D7 — Providers at launch

Google Drive, Gmail and Notion, already implemented as connectors. Google's restricted scopes (Drive full read, Gmail) need Google's app verification and, for Gmail, a security assessment before real users can consent; this is P6.9 and blocks launching those two for end users, not the design. Notion has no review step for a public integration beyond Notion's listing rules. `[unverified]` against the providers' current policies.

## Cosmos example

1. Gabriel applies a destination: `kind: Connection, name: cosmos_prod, role: destination, spec: { type: cosmos, base_url: ..., org: ..., key: { secret: cosmos_key } }` and creates a `connect`-scoped key for the Cosmos backend.
2. Cosmos adds a "Connect" button that calls steps 1 to 4 above.
3. After the redirect, Cosmos calls `POST /v1/syncs` with the account, the folder or database the user picked (listed through `GET /v1/accounts/{id}/discover`), and a table name.
4. Cosmos shows status from `GET /v1/syncs?owner=user_7` and reacts to `account.dead` by asking the user to reconnect, which reuses the same account id (P6.7 D3).

## Open points

- Whether the Cosmos table is per user or shared with an owner column; that is Cosmos's choice and needs a mapping field that can add the owner (D3).
- A JavaScript snippet or SDK for the browser step (`@orbit/connect`); not needed for v1, redirect-only works.
