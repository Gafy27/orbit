# P6.7 Connected accounts and the token vault

Status: DONE (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q13 to Q17 and blockers B-14, B-19 open.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) (config, secrets only by reference), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md) (atomic file writes), [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) (state volume, restart rule).
Feeds: [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), [P6.8](PHASE6_P6.8_HOSTED_CONNECT_FLOW_AND_ACCOUNT_EVENTS.md), [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md).
Research: [Composio and Nango account models](indexing/CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md).

## Design explained

For many users, Orbit needs a place that says who each grant belongs to, what it allows and whether it still works, and that keeps the tokens encrypted. This unit is that place. It has three kinds of record. An **integration** is configuration: one OAuth client of one provider with its scopes, for example "Google Drive, public" or "Notion". A **connected account** is one user's grant under an integration: an opaque id, an owner id that the host application chose for its user, the provider's own subject for that user, the scopes actually granted, a status, and the encrypted tokens. A **connect attempt** is a short-lived record of a consent flow in progress (P6.8). The module that stores accounts is called the **vault**. Its callers see accounts and a few operations, never rows, keys or files. [pass 1]

Follow one account. A user of the host application connects Notion. The vault creates an account with a new id such as `acct_` and random characters, owner `org_42:user_7`, integration `notion`, the workspace as subject, and an encrypted token pair. A job names that id. Each refresh saves the new pair with a version number, and only if the version has not moved. When Notion refuses a refresh, the vault marks the account dead with a reason, and the next reconnect updates the same account. When the host deletes the account, Orbit revokes the grant at the provider and removes the row. The production vault is a Postgres database; a single operator can use a local encrypted file instead, with no database. [pass 1]

## Context and scope

P6.6 pass 2 kept one encrypted file per named credential. That fits one operator and fails for a service: no owner, no listing, no safe sharing between serve processes. Composio and Nango both split the provider app from the user's grant and tie the grant to an owner id that the host sets (research note). This unit takes that shape and keeps the Orbit constraints: secrets only by reference in the config, one Node process per host, checkpoints stay files under the state directory. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** Store many users' grants with an owner, a provider subject, granted scopes and a status. [pass 1]
- **G2 —** Keep tokens encrypted at rest with a key from the environment, and rotate that key without downtime and without a reconnect. [pass 1]
- **G3 —** Let several `orbit serve` processes and one-shot `orbit run` processes share accounts safely: no lost update, no double refresh. [pass 1]
- **G4 —** Let one operator run without a database. [pass 1]
- **G5 —** Never return a token from any list, status, event or log. [pass 1]

**Non-goals**

- The consent pages and server API (P6.8).
- Refresh logic and death rules (P6.6).
- Job checkpoints; they stay files (P1.3).
- A key management service. The key ring is environment variables in v1 (Q16).
- Row-level security inside Postgres. One vault role reaches one schema; owner separation is enforced by the vault interface and the connect API.
- Deleting data that a job already wrote to Rift or Cosmos (Q17).

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Integration set | The configured OAuth clients, their scopes and their secret references | Look up an integration by name; refuse an unknown one | Config (P1.1), environment |
| Vault | Storage, encryption, key ring, versions, leases, status | Create, load for the provider, save if unchanged, lease, mark, list without secrets, delete | A backend: Postgres, or the local file |
| Postgres backend | Tables, the vault role, migrations, the lease rows | Nothing beyond the vault interface | A Postgres database reached by a DSN from the environment |
| File backend | One encrypted file on the state volume, atomic writes, a process lock | The same interface for one operator | The state directory (P5.3 D4) |

## Decisions and rationale

### D1 — Vocabulary: integration, connected account, owner, subject

Orbit uses these four words. An **integration** is a named OAuth client of a provider. A **connected account** is one grant under one integration. The **owner** is an opaque string that the host application supplies for its user or tenant (for a B2B host, a value that includes the tenant, such as the workspace id then the member id); Orbit never interprets it and never receives it from a browser. The **subject** is the provider's stable id for the person or workspace that granted access, plus a human label (Google: the email; Notion: the workspace name). [pass 1]

| Account field | Meaning | Secret? |
|---------------|---------|---------|
| id | Opaque, random, unguessable, never reused. Prefix `acct_` | No |
| integration | Name of the integration it belongs to | No |
| owner | Host-supplied owner string | No, but personal data; not shown on the status path |
| subject id and label | Who granted access at the provider | Label is personal data |
| scopes granted | The scopes the provider reported | No |
| status and reason | D4 | No |
| created, last refreshed, last used | Times | No |
| version | Counter, +1 on every token save | No |
| key id | Which key encrypted the token blob | No |
| token blob | Access token, refresh token, expiry, and a one-way fingerprint of the refresh token | Yes, encrypted |

The fingerprint is the double SHA-512 hash of the refresh token that Google's security events use to name a token (P6.8 D8). Storing the hash does not reveal the token. [pass 1]

### D2 — Integrations are configuration, and the secrets stay in the environment

The config has an `integrations` list. Each entry has a name, a provider kind (`google` or `notion` in this phase; the kind picks the provider adapter, P6.6 D9), an environment variable name for the client id, one for the client secret when the provider issues one, the scopes to request, and the redirect URI of the hosted flow (P6.8). It holds no value. Two integrations may use the same provider kind with different clients and scopes; that is how the owner's personal Drive project and a public Drive project coexist (P6.9 D1). Changing an integration needs a restart (P5.3 D3). [pass 1]

### D3 — Account identity and uniqueness

An account id never changes. A reconnect updates the same account (P6.8 D6). Within one integration, the pair (owner, subject) is unique: connecting the same Google Account twice for the same owner updates one account instead of creating two. One owner may hold several accounts for one integration with different subjects (a personal and a work Google Account), as Composio and Nango both allow; a job names exactly one. [pass 1]

### D4 — Status: active, dead, disabled

| Status | Meaning | Reason values |
|--------|---------|---------------|
| active | Usable | none |
| dead | The grant is refused or revoked; only a reconnect restores it (or a provider event that proves it was a false alarm) | `refused`, `revoked_by_user`, `revoked_by_provider_event`, `scope_missing`, `account_disabled` |
| disabled | The operator or the host paused it; jobs fail with class `config`, nothing is refreshed | `paused` |

A connect attempt is not an account status. An account exists only after a successful consent. Deleting an account removes the row (D9). [pass 1]

### D5 — The vault interface

What a caller of the vault must know, and no more:

| Operation | Behavior |
|-----------|----------|
| Create or update from consent | Given integration, owner, subject, scopes and a token set, create the account, or update the one with the same (owner, subject) and clear its dead flag. Returns the id and whether it was new |
| Load for refresh | Returns the decrypted token set and the version, to the token provider only. No other module can call it |
| Save if unchanged | Writes a new token set only if the stored version equals the given one. Otherwise returns "superseded" and the stored version |
| Lease | Acquire the refresh lease for an account for a bounded time, or learn that another holder has it. Released on save or on expiry |
| Mark | Set status and reason, or clear them; returns whether it changed |
| List | Accounts matching integration, owner or status, with no token and no fingerprint |
| Find by token fingerprint | For Google security events; returns account ids |
| Delete | Remove the account and its lease. The caller revokes at the provider first (D9) |

Every operation that changes status also appends an account event row (P6.8 D7) in the same transaction. The vault never logs a token or a decrypted blob. [pass 1]

### D6 — Postgres is the production backend

The vault uses its own schema in a Postgres database named by a DSN in the environment. The database user has only the rights the vault needs on that schema; it is not the DSN of any Postgres source (P2.1). Tables, in words: accounts (the fields in D1); connect attempts (P6.8); account events and an outbox of deliveries (P6.8 D7); and a schema version row. Migrations run only when the operator runs `orbit vault migrate`; `orbit serve` and `orbit run` refuse to start with exit 2 if the schema version is not the one they expect, and they never alter the schema. The two Orbit processes talk only through these tables; no process relies on a session-level database lock, so a connection pooler in front of the database does not break the vault. [pass 1]

### D7 — Encryption at rest and a key you can rotate

The token blob is encrypted with an authenticated cipher (AES-256-GCM) with a fresh random nonce per write. The associated data bind the blob to its account id and integration, so a blob copied into another account's row fails to decrypt. Client secrets are never in the vault. [pass 1]

Keys come from the environment as a key ring: one active key and zero or more retired keys, each with a short id. The active key encrypts. Any key in the ring decrypts, and each row records the id that encrypted it. Rotation has four steps: add the new key as active and keep the old one as retired; restart serve processes (the ring is read at start, P5.3 D3); run `orbit vault rekey`, which re-encrypts every row in resumable batches, one compare-and-set per row so it cannot overwrite a fresh refresh; remove the old key once `orbit vault status` shows no row on it. `orbit vault status` prints counts per key id and per account status, and no secret. [pass 1]

A row whose key id is not in the ring fails with class `config` and exit 2 for the jobs that use it; the account is not marked dead, because the grant is fine. Losing every copy of the key means every account must be reconnected; no recovery exists, and a database backup without the key is useless on purpose. The operator keeps the key backup separate from the database backup. A hosted key management service that wraps a data key (as Nango does) is a later option (Q16). [pass 1]

### D8 — Versioned saves and the refresh lease

Two processes must not both refresh one account, and a stale write must never win. Each token save carries the version it started from and succeeds only if the stored version still equals it. To refresh, a process first takes the account's lease: a row marked with a holder id and an expiry that is longer than the provider request's own timeout. A crashed holder's lease simply expires. A process that does not hold the lease waits briefly and reads the account again; if the version moved it uses the new tokens. If a process loses its lease mid-refresh and its save is rejected, it discards its result and re-reads, and a refusal tied to the old version is not a dead grant (P6.6 L4). [pass 1]

### D9 — Deleting an account revokes first, then removes

Delete asks the provider adapter to revoke the grant, best effort, then removes the account, its lease and its pending events' tokens. A revoke failure is logged and the delete proceeds, because a user's request to remove their data must not depend on the provider being up. Jobs that name a deleted id fail at `orbit check` and at run time with class `config`. The account events record who asked (the API key id, not a person) and when. [pass 1]

### D10 — The file vault for one operator

For one operator, an encrypted file under the state directory implements the same interface. The file is created with mode 600 where file modes exist, `orbit check` warns on wider access, writes are atomic (temporary file, then rename, like the P1.3 state file), and the same key ring protects it. Account ids are `local:` and the integration name. It has no owner, no listing across owners, no events outbox and no cross-process lease beyond a short file lock. An operator who keeps a refresh token in a secret manager may instead name an environment variable or a writable file that holds it; the provider writes a replaced refresh token back to the file, and if it cannot, the run fails after the current use and says to update the secret (Q13). [pass 1]

## Invariants

- **L1 —** No operation other than "Load for refresh" returns a token, and only the token provider calls it. [pass 1]
- **L2 —** A token save never overwrites a newer version. [pass 1]
- **L3 —** Every row decrypts only with its own account id and integration as associated data. [pass 1]
- **L4 —** A status change and its event are written in one transaction. [pass 1]
- **L5 —** The vault never starts against a schema version it was not built for. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q13 | Is a writable file the right shape for the external-secret option on the file vault, or a secret-manager adapter? | The brief named an external-secret option, no manager was named | D10 | Owner gate. A: file or environment variable with write-back to a writable file (recommended: no extra service); B: also a secret-manager adapter later |
| Q14 | Build the vault in Orbit, or use a hosted connector service such as Composio or Nango? | Both exist and hold tokens for you; the owner asked for "what they do" | The whole of P6.6 to P6.8 | Owner gate. A: build in Orbit (recommended: small, runs on one host with Postgres, keeps tokens beside Rift and Cosmos); B: adopt a hosted service for connections and keep only the job side in Orbit |
| Q15 | A hosted service means many accounts, so how do jobs for 1,000 users get defined? | Today every job is written in the config and has one account (P6.6 D10); the checkpoint, scheduler and status are per job | D3, P1.3, P5.1, P5.3 | Owner gate. A: one job per account in v1, and a later unit that expands one job template into one run per active account (recommended: the expansion changes checkpoint keys, the scheduler and status, so it needs its own design); B: design the expansion now |
| Q16 | Key custody | Environment key ring is simplest; a hosted key service adds an outside dependency | D7 | Owner gate. A: environment key ring in v1 (recommended); B: envelope encryption with a key service from the start |
| Q17 | When an account is deleted, should Orbit also delete what it already wrote to Rift or Cosmos for that account? | Google's assessment page says apps must be able to delete user data on request; Orbit writes elsewhere | D9 | Owner gate. A: no, the host application decides and uses the account-deleted event (recommended); B: Orbit deletes the files it wrote under a per-account prefix |
| B-14 | Whether Postgres is acceptable as a required dependency for the hosted mode on the owner's deployment | No deployment target for the hosted mode is named | D6 | Owner confirmation |
| B-19 | Whether rows must be isolated per tenant inside the database (separate schemas or databases) for any customer | No customer requirement exists yet | D6 | A customer or compliance requirement |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G5, D1–D10, L1–L5, Q13–Q17, B-14, B-19 | First pass: integrations as configuration, connected accounts with owner and subject, a vault interface with Postgres and file backends, AES-256-GCM with a key ring and `orbit vault rekey`, versioned saves and a refresh lease, revoke-then-delete, Q13 moved here from P6.6 | D6: a session-level database lock, which fails behind a connection pooler. D6: one table per provider, which repeats the same fields. D7: one key with no ring, which makes rotation a downtime event. D3: one account per owner and integration, which forbids a personal and a work account. D4: a `pending` account status, which leaves dead rows for abandoned consents; attempts are a separate record | owner, t462u/t463u (multiple connected accounts the way Composio and Nango do it); D1–D10 proposed by designer, not reviewed |
