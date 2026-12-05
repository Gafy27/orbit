# P8.4 Connections and secrets

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.1, P6.7 (key ring, accounts). Amends P1.1 D3 (secrets by `_env` name) by listing: in service mode a secret is a stored, encrypted value.

## Design explained

The operator defines **sources and destinations once as named connections** and reuses them across jobs. A connection's credentials are one of: a stored **secret** (API key, DSN, token), or a connected **account** (an OAuth grant: the operator's own, made with `orbit auth` or the connect flow, or an end user's). A job never holds a credential.

## Decisions

### D1 — Connection = connector settings + credential reference

`spec` is the connector's own settings (the existing zod schema for that `type`), where any secret-bearing field takes `{ secret: NAME }` instead of an `_env` name, and an OAuth-based connector takes `account: acct_...`. Example: `{ type: postgres, dsn: { secret: app_db_dsn }, table: ... }` has the table on the job, the DSN on the connection. A connection is checked (`POST /connections/{name}/check`) the same way `orbit check` checks a source today: read-only.

### D2 — Secret storage

Secrets are stored in `secrets.blob` with the vault's AES-GCM and key ring (`ORBIT_TOKEN_KEYS`, `kid` per row), with the secret name and tenant id bound as additional authenticated data so a blob cannot be moved to another row or tenant. The key ring comes into ECS from AWS Secrets Manager as an environment variable (Q2). Rotation follows P6.7: new key first, rows re-sealed on next write and by a background sweep, old key removed after the sweep reports zero rows on it.

### D3 — Secrets are write-only

No route, log, event, webhook, run record or error returns a secret value. `GET /secrets` returns name, version, key id, updated time. The only readers of a value are the connector code in a worker, through a resolver that takes `(tenantId, name)`. A secret cannot be read back even by an admin key; losing it means rewriting it. The redaction filter on `run_events` gets the resolved values of the run's secrets as a deny list, in addition to its patterns (P4.1).

### D4 — Resolution happens at run time, in the worker

The worker loads the job, resolves its connections, fetches and decrypts the secrets and accounts it needs, holds them in memory for the run, and never writes them to disk. A missing secret fails the run before any read, class `config`, and the API's job view shows the run as failed with the missing name.

### D5 — Operator accounts and end-user accounts share one table

An account with owner `operator` (or any owner the operator picks) is created by `orbit auth INTEGRATION --api` (the loopback flow of P6.6, but the token lands in the service vault through the API instead of a local file). An end user's account comes from the connect flow (P8.5). Both are `accounts` rows; connections reference them by id. A connection that references an account whose status is dead or disabled makes its jobs fail with class `auth` or `config` as P6.6 and P6.7 already define.

### D6 — Integrations (OAuth clients) move to the database

`integrations` in the file config named env vars for client id and secret. In service mode an integration is a row (`tenant_id`, `name`, `provider`, `client_id`, `client_secret` as a secret reference, `scopes`, `redirect_uris`) managed by `PUT /v1/integrations/{name}` and by `kind: Integration` in a manifest. A tenant (host application) may bring its own OAuth client (so its users see its name on the consent screen, as P6.9 requires for Google verification) or use the operator's shared one.
