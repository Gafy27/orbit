# P8.4 Connections and secrets

Status: DONE (pass 2, 2026-12-06). Not reviewed. No D is BINDING.
Depends on: P8.1, P6.7 (key ring, accounts). Amends P1.1 D3 (secrets by `_env` name) by listing: in service mode a secret is a stored, encrypted value.

## Design explained

The operator defines sources and destinations once as named connections and reuses them across jobs. A connection's credentials are either a stored **secret** (API key, DSN, token) or a connected **account** (an OAuth grant, either the operator's own or an end user's). A job never holds a credential.

## Decisions

### D1 — Connection = connector settings + credential reference

`spec` is the connector's own settings (the existing zod schema for its `type`). A secret-bearing field takes `{ secret: NAME }` instead of an `_env` name. An OAuth connector takes `account: acct_...`. Example: `{ type: postgres, dsn: { secret: app_db_dsn } }` on the connection, with the table on the job. A connection is checked by `POST /v1/connections/{name}/check`, read-only, as `orbit check` does today.

### D2 — Secret storage

Secrets are stored in `secrets.blob` with the vault's AES-GCM and key ring (`ORBIT_TOKEN_KEYS`, one `key_id` per row). The secret name and tenant id are bound as additional authenticated data, so a blob moved to another row or tenant fails to decrypt. The key ring comes from AWS Secrets Manager as an environment variable (Q2). Rotation follows P6.7: add the new key, re-seal rows on write and in a sweep, remove the old key once it holds zero rows.

### D3 — Secrets are write-only

No route, log, event, webhook, run record or error returns a secret value. `GET /v1/secrets` returns name, key id and updated time. Only connector code in a worker reads a value, through a resolver keyed by `(tenantId, name)`. An admin key cannot read a value back; losing one means rewriting it. The redaction filter on `run_events` adds the run's resolved secret values to its deny list, on top of its patterns (P4.1).

### D4 — Resolution happens at run time, in the worker

The worker loads the job, resolves its connections, decrypts the secrets and accounts it needs, holds them in memory for the run, and never writes them to disk. A missing secret fails the run before any read, with class `config`, naming the secret.

### D5 — Accounts

An account row is either an end user's (created by the connect flow, P8.5) or the operator's own. The operator's own are created by the same connect flow with `owner: operator`, so there is no separate CLI loopback path. Connections reference accounts by id. A dead or disabled account fails the jobs that use it with class `auth` (P6.6, P6.7).

### D6 — Integrations (OAuth clients) are rows

An integration row holds `tenant_id`, `name`, `provider`, `mode` (`native` or `brokered`, P8.7), `client_id`, `client_secret` (a secret reference), `scopes` and `redirect_uris`. Managed by `kind: Integration` in a manifest (P8.3 D2) and by `PUT /v1/integrations/{name}`, which takes the same document. v1 uses the operator's one OAuth client per provider. Per-tenant OAuth clients, which P6.9 may require for consent-screen names, are not designed here.
