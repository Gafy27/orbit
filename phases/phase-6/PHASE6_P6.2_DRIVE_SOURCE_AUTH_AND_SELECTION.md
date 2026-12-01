# P6.2 Google Drive source: auth and selection

Status: draft (architecture pass 3, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q3 and blockers B-1, B-8 open. Q2 and Q12 resolved in [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md).
Depends on: [P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md), [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md).
Research: [auth note](indexing/DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md), [folder scope note](indexing/DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md), [consent and token refresh](indexing/OAUTH_CONSENT_AND_TOKEN_REFRESH.md).

## Design explained

A Drive job needs to prove who it is, and to say which files it means. This unit decides the credential a job holds, the Drive scope it requests, and how it picks the folder tree or shared drive it follows. Consent, token storage and automatic renewal live in [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md). Incremental listing lives in P6.3. Destinations live in P6.4. [pass 2]

Take a team that keeps contracts in one Drive folder. An operator runs `orbit auth drive` once in a browser, and the job config names the folder id, the OAuth client, and a filter of PDFs and Google Docs. `orbit check` uses a refreshed access token, reaches the folder, prints the Google account email and the folder's name, and lists nothing else. `orbit serve` then renews that token by itself. A service account remains available for folders that are shared with an account's email instead. [pass 2]

## Context and scope

[P6.1](PHASE6_P6.1_SINK_SEAM_AND_FILE_BATCHES.md) says a Drive source yields file batches. [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md) owns the OAuth grant. [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md) set the shared client rules (pacing, retry, redaction, failure classes) that this source reuses. This unit owns the config, the choice of credential kind, the Drive scope and the folder scope. [P6.3](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md) owns what happens after the folder scope is known.

## Goals and non-goals

**Goals**

- **G1 —** A Drive job can run unattended, renewing a person's OAuth grant by itself after a one-time consent, or using a service account as an alternative. [pass 2]
- **G2 —** The job's scope is one folder tree or one shared drive, stated in the config, and nothing outside it is read. [pass 1]
- **G3 —** No credential text appears in the config, a log line, the state file or the rejects file. [pass 1]

**Non-goals**

- Domain-wide delegation and impersonating users.
- An account-wide job, name globs, or full-text search.
- Writing to Drive. The source is read-only.
- The consent UI, the token store and the refresh loop, which are [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md).

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Credential kind | Whether the job uses a user OAuth grant or a service account | Access tokens for each request; class `auth` when the provider or Google refuses | P6.6 for OAuth; the shared API client of P4.1 |
| Drive scope | The OAuth scope the job requests | What the consent screen asks for, and what listings can see | P6.6 D3, which must be able to obtain it |
| Folder scope | The root, the recursion rule and the MIME filter | Which files the source considers | P6.3 for how changes are filtered by it |
| Check | A read-only proof that the credential reaches the root | Account email, root name, root kind | P1.1 D5 `orbit check` |

## Decisions and rationale

### D1 — A new source type, `gdrive`, that yields files

The source block takes `type: gdrive` and yields file batches (P6.1 D5). The Drive connector is compiled in, like the Phase 4 connectors, and uses the same shared client for pacing, `Retry-After`-style waits, redaction and failure classes. Its fields are the credential (D2), the Drive scope (D7), the selection (D3), the export choices ([P6.3 D6](PHASE6_P6.3_DRIVE_INCREMENTAL_SYNC_EXPORT_AND_QUOTAS.md)) and the limits (P6.3 D7). [pass 1]

### D2 — A user OAuth grant is the default; a service account remains an optional alternative

The job names a credential kind, `oauth` or `service_account`. When the kind is absent, it is `oauth`. Exactly one kind's fields may be set. [pass 2]

For `oauth`, the config names the OAuth client (client id, and a client secret if the console issued one) by environment variable or file reference, a credential name that points at the token store in [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), and nothing that holds a token. Two jobs may share one credential name, and then they share one grant, one refresh and one lock (P6.6 D6). The source calls Get for each request that needs a token, and Recover once if Drive answers 401. A dead grant is class `auth` and is handled by P6.6 D7, including the instruction to rerun `orbit auth drive`. Consent is never started by `orbit run` or `orbit serve`. [pass 2]

For `service_account`, the config names where the account's key is, never the key. Exactly one of two fields is set:

| Field | Meaning |
|-------|---------|
| `credentials_env` | The name of an environment variable whose value is the service-account key document |
| `credentials_file` | A path to a file that holds the key document; the file must be outside the repository and, on a system with file modes, readable only by its owner, or `check` warns |

A service account reaches only what has been shared with it; a folder that has not been shared is answered as not found, and `check` says that in plain words. The account's email address is not a secret and is printed by `check` so the operator knows whom to share the folder with. There is no refresh token and P6.6 is not used. This is the path for an unattended job that should not act as a person, or for which a user OAuth grant is not available. [pass 2]

The key's contents, the private key, the refresh token and every access token are redacted everywhere (P4.1 redaction, P6.6 L1). [pass 2]

### D3 — Selection: one root, one recursion rule, one MIME filter

| Field | Meaning | Default |
|-------|---------|---------|
| `folder_id` | The folder whose tree the job follows | none; exactly one of `folder_id` and `shared_drive_id` is required |
| `shared_drive_id` | A whole shared drive | none |
| `recursive` | Whether subfolders are followed | yes |
| `mime_types` | An allow list of exact MIME types or prefixes such as `image/`; the Google-native types are named by their full types | all file types that can be fetched or exported |

A job with neither root is a config error, because "everything the account can see" has no stable meaning. Every Drive request from this source sends the shared-drive flags ([folder scope note](indexing/DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md)). A folder is walked by listing its live children page by page, because Drive has no recursive query. Folders themselves are never written to Rift; a folder only shapes paths. [pass 1]

### D4 — Shortcuts, unsupported types and other skips

Shortcuts are skipped. A shortcut can point outside the chosen tree, can form a loop, and carries the ACL of its parent rather than its target's. Google-native types that cannot be exported to a file by the plain export call, such as Google Vids, Forms and Sites, are skipped too. Each skip is counted in the summary line with its reason, and is not a rejected file, because nothing went wrong. A file the caller may not download (the download capability is false, or the file is flagged abusive) is a rejected file with class `forbidden`; the source never sets the flag that acknowledges abusive files. [pass 1]

### D5 — If a file shows more than one parent

The files resource lists parents as an array, and the pages read do not say whether more than one can occur for an ordinary file (B-8). The source takes the first parent that lies under the root, and logs the case at warning level when more than one does. [pass 1]

### D6 — `orbit check` for a Drive job

`check` obtains a token (Get, for OAuth; a signed token, for a service account), reads the root's metadata, and prints the account email, the root's name, whether it is a shared drive, and the export formats the job would use. For OAuth it also reports, from Check, whether a grant exists. It does not list the tree, fetch a change token, download a byte, open a browser, or contact Rift beyond what the destination's own check does. A refused root exits 2 for a not-found or permission answer on the root (config, nothing sent), and exits 1 for a transient Drive error. A missing or dead OAuth grant exits 2 and names `orbit auth drive`. [pass 2]

### D7 — The Drive scope is `drive.readonly`

The OAuth grant, and the service account, request `drive.readonly`: view and download the user's Drive files. That is the narrowest published scope that can list a folder the user already has and download or export its files. [pass 2]

`drive.file` was weighed and rejected as the default. It is non-sensitive and is one of the two Drive scopes the device flow allows, but it covers only files the app created or the user opened or shared with the app through the Google Picker or the app's file picker. A batch job that is pointed at an existing folder id has no picker, so that scope cannot see the tree. `drive.metadata.readonly` cannot download content. The broader `drive` scope can write, which this source must not do. [pass 2]

`drive.readonly` is a restricted scope. The consent screen is Personal mode, as decided in [P6.6 D3](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md): no OAuth app verification, and no seven-day Testing expiry. Whether a security assessment still applies when this Personal-mode app stores Drive content in Rift is B-1. A service-account job that reads only resources shared with it is the "service-owned data" case in Google's exemption list, and does not use a user OAuth consent screen. [pass 3]

## Invariants

- **L1 —** The source only ever reads from Drive. [pass 1]
- **L2 —** The config, logs, state file and rejects file contain no key, token or private key text. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q3 | Is one folder or one shared drive per job the right scope, and are shortcuts left out? | The owner named files in Drive without a scope | D3, D4 | Owner gate: A one root per job, shortcuts skipped (recommended); B also allow following shortcuts, which needs loop and boundary rules |
| B-1 | Whether a security assessment still applies when this Personal-mode app stores Drive content in Rift | Official pages exempt Personal apps from verification; the assessment is described as part of restricted-scope verification. Audience is Personal (Q12). | D7, P6.6 D3 | Confirm against the current verification page for Personal mode |
| B-8 | Whether an ordinary file can have more than one parent | Not stated in the pages read | D5 | Read the current files reference note on `parents`, or test in a sandbox account |

Q2 (OAuth with a refresh token versus a service account only) is resolved by [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md): OAuth with automatic renewal is the default, and a service account remains an alternative (D2). The earlier recommendation of service-account-only is withdrawn. Q12 is resolved in [P6.6 D3](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md): the consent screen is Personal mode.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, L1–L2, Q2, Q3, B-1, B-8 | First pass: a `gdrive` file source, a service account named by environment variable or file reference, a read-only scope, one folder or shared drive per job with a recursion flag and MIME allow list, shortcuts and unsupported types skipped, a read-only `check` | D2: a static OAuth access token, which expires within the hour. D2: a key value in the config, which breaks P1.1 D3. D3: an account-wide default root, which has no stable scope. D4: following shortcuts in v1, which can loop or leave the tree | owner, t446u/t447u (Drive files into Rift); D1–D6 proposed by designer, not reviewed |
| 2 | 2026-12-01 | draft | G1, D2, D6, D7, B-1, Q2 | OAuth with automatic renewal is the default credential; a service account remains an optional alternative; Drive scope is `drive.readonly`, with `drive.file` rejected as insufficient for a folder walk; consent, store and refresh deferred to P6.6; Q2 resolved; B-1 narrowed to the assessment question for exempt audiences | D7: `drive.file` as the default, which needs a picker this job does not have. D2: dropping the service account, which remains useful when a folder is shared with an account email and no person should be the grant | owner, t448u/t449u (OAuth with automatic token renewal for Drive); D2, D7 proposed by designer, not reviewed |
| 3 | 2026-12-01 | draft | D7, Q12, B-1 | Q12 recorded: Personal mode (P6.6 D3); D7 and B-1 updated — no verification, no seven-day Testing expiry; B-1 narrowed to the assessment question for Personal mode | none in this unit (alternatives rejected in P6.6 pass 2) | owner, Q12=A (Personal mode) |
