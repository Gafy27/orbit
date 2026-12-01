# P6.6 OAuth token provider

Status: draft (architecture pass 2, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q13 and blockers B-1, B-9, B-10 open. Resolves P5.3 Q7, P6 Q2 and Q12.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P5.2](../phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md), [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md).
Feeds: [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md), and later any Phase 4 OAuth source.
Research: [consent and token refresh](indexing/OAUTH_CONSENT_AND_TOKEN_REFRESH.md).

## Design explained

A long-running job that acts as a person needs a grant that can be obtained once, stored safely, and renewed without that person being present. This unit is the module that does only that. Callers ask for a valid access token and learn when the grant is dead. They never see a refresh token, a consent URL, or the store format. The first consumer is the Drive source; the interface is not shaped around Drive, so a Notion public integration or another OAuth API can use it later. [pass 1]

Take two Drive jobs in `orbit serve`, both using the same Google account. Their access token has a minute of life left. The first job's request triggers one refresh; the second waits and uses the new token. Hours later the operator revokes the app. The next refresh is refused. Both jobs fail with class `auth`, the status path says the grant is dead and that the operator should run `orbit auth drive`, and no further refresh is attempted until a new grant is stored. [pass 1]

## Context and scope

[P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) decides that a Drive job defaults to a user OAuth grant, keeps a service account as an optional alternative, and picks the Drive scope. This unit owns consent, storage, refresh, concurrency and death. A service-account job does not use this module. [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md) designed API sources around a static token from the environment; this unit is the listed amendment that adds OAuth refresh as a shared option. [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) Q7 asked whether Orbit should refresh OAuth tokens; this unit answers yes.

## Goals and non-goals

**Goals**

- **G1 —** An operator completes consent once, on a machine that can drive a browser, and a headless `orbit serve` host can then renew access tokens by itself. [pass 1]
- **G2 —** The refresh token never appears in the config, the repository, a log line, a commit message, the status body or the process environment of a running job (it may sit in the encrypted store, or in an external secret the operator named). [pass 1]
- **G3 —** Two jobs that share a credential in one serve process perform at most one refresh at a time. [pass 1]
- **G4 —** A dead grant fails the affected jobs with class `auth`, is visible on the status path, and tells the operator which `orbit auth` command to rerun. It does not take the serve process down. [pass 1]

**Non-goals**

- A browser or a graphical prompt inside `orbit serve`.
- The device authorization grant for Drive (D2).
- Domain-wide delegation or impersonating Workspace users.
- Automatic renew of a dead refresh token; that always needs a person.
- Implementing a Notion (or other) consent adapter in this phase; only the seam is ready for one.
- Cross-Account Protection (RISC) event subscriptions; a refused refresh is detected on use.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Token provider | Consent, the store, access-token lifetime, refresh, the per-credential lock | A valid access token, or a dead-grant error | The provider's token endpoint |
| Token store | Encryption, file mode, atomic writes, an external-secret option | Durable grants across restarts | The state volume (P1.3, P5.3 D4) |
| `orbit auth` | The one-time browser flow | A stored grant, or a clear failure; no token printed | A Desktop-app client for Drive |
| Serve status | A secret-free view of grant health | "ok", "expiring soon", or "dead, rerun orbit auth …" | P5.3 D1 |

## Decisions and rationale

### D1 — A shared token-provider seam

A token provider has four duties, and no others:

| Duty | Meaning |
|------|---------|
| Get | Return a valid access token for a named credential, refreshing first if the current one is at or near expiry. |
| Recover | After a caller received a 401 from the API, refresh once and return a new access token, or declare the grant dead. Two Recover calls for the same 401 window share one refresh (D6). |
| Check | Say whether a grant exists for the credential and whether it is currently usable. Writes nothing, prints no secret. This is what `orbit check` and the status path call. |
| Auth | The interactive command that obtains a grant and writes the store. |

The credential has a name, a provider (`gdrive` today; others later), and the references to its client id and store. Callers never pass a refresh token, never set a timeout for refresh, and never implement backoff for the token endpoint themselves; the provider does. A second provider, such as a Notion public integration, would supply its own Auth adapter and token endpoint, and reuse Get, Recover, Check, the store and the lock. That is the "somewhat general-purpose" shape: today's work is Drive, the interface is not. [pass 1]

### D2 — Consent is `orbit auth`, and for Drive it uses the loopback redirect

`orbit auth drive` is the one-time consent command. It is not part of `orbit serve` and not part of `orbit run`. It may run on a different machine from the serve host, as long as the resulting store (and the encryption key) reach the serve host's state volume. [pass 1]

Two flows were compared against Google's pages ([research note](indexing/OAUTH_CONSENT_AND_TOKEN_REFRESH.md)):

| | Loopback redirect (desktop app) | Device flow (TVs and limited-input devices) |
|--|----------------------------------|-----------------------------------------------|
| What the operator does | A browser on the same machine, or on a machine that can reach the listener through a forwarded port, completes Google's consent page | The host prints a URL and a user code; the operator types them on any other device |
| Headless host | Needs a browser somewhere: run the command on a laptop and copy the store, or run it on the host and forward the loopback port | Works without a browser on the host |
| Drive scopes Google allows | Any Drive scope the project may request, including `drive.readonly` | Only `drive.appdata` and `drive.file`. `drive.readonly` is not on the allowed list |
| Client type | Desktop app | TVs and Limited Input devices |
| Still supported | Yes, for desktop apps. Deprecated for Android, Chrome and iOS. The older out-of-band copy-and-paste redirect is not supported | Yes, inside its allowed-scope list |

The device flow would be more convenient on a headless host, and is rejected as the Drive consent path because it cannot request the scope a folder sync needs ([P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) D7). `orbit auth drive` therefore uses the loopback flow: [pass 1]

- The OAuth client is a Desktop app. The client id, and the client secret if the console issued one, are named by environment variable or file reference, never stored in the config as values. Desktop apps are public clients; the command always uses PKCE with the S256 method.
- Orbit listens on `http://127.0.0.1` at an unused port, which is the form Google documents. It does not use `localhost`, to avoid the firewall issues Google notes, and it does not use the deprecated out-of-band redirect.
- It opens the system browser when one is available; otherwise it prints the authorization URL and waits. After consent it serves a short page that tells the operator to close the browser and return to the terminal.
- The authorization request includes a state value that must match on the redirect. The command exchanges the code, with the PKCE verifier, at Google's token endpoint. If the response has no refresh token, the command fails and tells the operator (B-10 may affect how the request is formed).
- It writes the grant to the store and prints the Google account email and that the store is ready. It never prints an access token, a refresh token, a code, or a verifier.

To use a headless serve host, the operator either runs `orbit auth drive` on a machine with a browser and copies the encrypted store onto the serve host's state volume, using the same encryption key, or runs the command on the host and forwards the chosen loopback port so a browser elsewhere can complete the redirect. [pass 1]

### D3 — The default Drive scope is `drive.readonly`; the consent screen is Personal mode

Scope choice is owned by the source ([P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) D7). This unit must request whatever scope the source names, and must refuse to start Auth for a scope the chosen flow cannot obtain. For Drive, that means the loopback flow is required when the scope is `drive.readonly`. [pass 1]

`drive.readonly` is restricted. The Google Cloud project's OAuth consent screen is Personal mode, limited to the creator's Google Account (Gabriel). Personal mode does not require OAuth app verification, does not show the unverified-app warning, and is not subject to the seven-day test-user refresh-token expiry that applies to External apps in Testing status. An External app In Production that stored this data on a server would need restricted-scope verification and a security assessment; this project does not use that audience. Whether a security assessment still applies to a Personal-mode app that writes Drive content to Rift remains B-1. [pass 2]

### D4 — An encrypted store on the state volume, or an external secret

The default store is a file under the state directory (the same volume P5.3 D4 already requires to survive a reboot). Suggested layout: one file per named credential, for example under `.orbit/tokens/`. The file is created with mode 600 on systems that have file modes, and `orbit check` warns if the mode is wider. Writes are atomic: a temporary file, then a rename, like the P1.3 state file. The file holds the provider, the account email, the scopes, the refresh token, the current access token and its expiry, and any refresh-token expiry the token endpoint returned. The whole file is encrypted with a key taken from an environment variable, never from the config and never from the repository. The key is not logged. `orbit serve` and `orbit run` refuse to start a job that needs the store if the key is missing (exit 2). [pass 1]

An operator who already keeps secrets in a manager may skip the local file and name an external secret instead: an environment variable or a file path that holds the refresh token (or a document the provider can read). That path must not be in the repository. If a refresh response includes a new refresh token, the provider writes it back: to the encrypted store always, and to an external file when the file is writable. If the external secret is an environment variable, or a file that cannot be written, the provider keeps the new token only in memory, the run fails after the current use if it cannot be persisted, and the log tells the operator to update the secret. Prefer a writable file for external secrets. [pass 1]

The store is not the P1.3 job checkpoint. Losing the store does not lose the Drive cursor; it only requires `orbit auth` again. [pass 1]

### D5 — Refresh before expiry, and once more after a 401

Get refreshes the access token when it is missing, or when its remaining lifetime is shorter than a small safety margin that the provider computes (a few minutes, not a knob). The refresh call uses the stored refresh token and the client id. A successful response replaces the access token and, if a new refresh token is present, the stored refresh token, in one atomic write. [pass 1]

When a caller gets a 401 from the API, it calls Recover. Recover refreshes once (or joins an in-flight refresh for the same credential) and returns the new token. The caller retries the API request once. If that retry is also 401, or if the refresh is refused, the grant is treated as dead (D7). The provider does not retry a refused refresh; a dead grant needs a person. Transient errors on the token endpoint (5xx, timeout, 429) use the same backoff family as P4.1, and do not mark the grant dead. [pass 1]

### D6 — One refresh at a time per credential, shared across jobs

A named credential is shared by every job in the process that names it. In `orbit serve`, two Drive jobs with the same credential share one in-memory access token, one store file, and one lock. The lock covers Get and Recover so that a refresh is started at most once at a time for that credential. A job that arrives while a refresh is in flight waits for it and uses the result. Jobs that use different credentials do not block each other. A one-shot `orbit run` in another process takes a short file lock on the store so two processes cannot interleave writes; it does not share in-memory state with serve. [pass 1]

### D7 — A dead grant is class `auth`, visible, and fixed by `orbit auth`

These events mark the grant dead: a refresh response of `invalid_grant`; a refresh response that says the token was revoked; a Check that finds no store; an access token that was recovered once and still yields 401. Documented reasons a Google refresh token can die include revocation, six months without use, a seven-day expiry for External apps in Testing status, time-limited access, and hitting the live-token limit. A password change is documented to invalidate refresh tokens that contain Gmail scopes; a Drive-only grant is not stated to die for that reason. The provider does not try to classify the reason beyond what the token endpoint says. Every dead grant is handled the same way: [pass 1]

- The job that needed the token fails with class `auth`, exit 1 under `orbit run`, and the P5.2 backoff under `orbit serve`. Other jobs that do not use this credential keep running. Other jobs that do use it fail the same way on their next Get or Recover, without each one hitting the token endpoint again, until a new grant is stored.
- The status path (P5.3 D1) shows, for each affected job and for the credential, that the grant is dead, a short reason if the endpoint gave one, and the exact command to rerun, for Drive `orbit auth drive`. The health and ready paths do not fail; a dead grant is not a dead process.
- The log line is secret-free and names the command. After the operator reruns `orbit auth drive` and a later Get succeeds, the dead flag is cleared and the backoff is cleared, as a successful run already does in P5.2 D2.

`orbit auth drive` may be run while serve is up. The next Get sees the new store. No process restart is required for a new grant; a change to the encryption key or to the client id still needs a restart, because those are read at start (P5.3 D3). [pass 1]

### D8 — This resolves P5.3 Q7 and P6 Q2, as a listed amendment

P5.3 Q7 asked whether Orbit should refresh OAuth tokens for API sources or keep only static tokens from the environment. P6 Q2 asked the same question for Drive. Both are answered here: Orbit refreshes OAuth grants through this provider. A static token or API key from the environment remains the path for sources that do not use OAuth, including Firecrawl and a Notion internal integration that uses an integration secret. A future Notion public integration would reuse this seam; its consent adapter is not designed in this phase. The text of P5.3 and of the Phase 4 specs is not edited; the amendment is listed in the [phase plan](../README.md) and in the [Phase 6 README](README.md). [pass 1]

## Invariants

- **L1 —** A refresh token is never written to the config, the repository, a log line, a commit message, or a status or health body. [pass 1]
- **L2 —** In one process, at most one refresh is in flight for a given credential. [pass 1]
- **L3 —** A dead grant never causes the serve process to exit, and never moves a job's checkpoint. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-1 | Whether a security assessment still applies when this Personal-mode app stores Drive content in Rift | Official pages exempt Personal apps from verification; the assessment is described as part of restricted-scope verification. Audience is Personal (Q12). | D3 | Confirm against the current verification page for Personal mode |
| Q13 | Is a writable file the right shape for the external-secret option, or should a secret-manager API be first-class? | The brief asked for an external-secret option; no manager was named | D4 | Owner gate: A a file or environment variable, with write-back to a writable file (recommended: no extra service in v1); B also a named secret-manager adapter later |
| B-9 | Whether a new Desktop-app client already authorizes every loopback URI of the documented form, or the operator must register the URI, including the port | The native-app page requires an exact match with an authorized URI | D2 | Try one Desktop-app client in the project; if Google returns `redirect_uri_mismatch`, the command should print how to add `http://127.0.0.1:port` on the client, or should use a fixed port the operator registered |
| B-10 | Whether the desktop authorization request must include an `access_type` of `offline` to receive a refresh token | The installed-app parameter table omits `access_type`; the exchange section says a refresh token is returned; the refresh section speaks of requesting offline access | D2 | If the first exchange has no refresh token, the command should retry the documented way (including an offline-access parameter if that is what Google expects) and fail clearly if it still has none; confirm on one consent before BINDING |

Q12 is resolved: the consent screen is Personal mode (D3). Internal was not chosen, because this project is not in a Workspace organization. External In Production was not chosen, because it would require restricted-scope verification and a security assessment. External Testing was not chosen, because its grants expire in seven days.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G4, D1–D8, L1–L3, Q12, Q13, B-9, B-10 | First pass: a shared token-provider seam, `orbit auth drive` with the loopback redirect and PKCE, an encrypted store on the state volume (mode 600, key from an environment variable) plus an external-secret option, refresh before expiry and once after a 401, one refresh at a time per credential, dead grants as class `auth` visible on status, resolving P5.3 Q7 and P6 Q2 | D2: the device flow for Drive, because Google's allowed-scope list omits `drive.readonly`. D2: the deprecated out-of-band redirect. D3: `drive.file` as the default Drive scope, which cannot walk an existing folder without a picker. D5: refreshing on every request, which wastes quota. D7: failing the health path when a grant dies, which would fight job isolation and a liveness probe | owner, t448u/t449u (OAuth with automatic token renewal for Drive); D1–D8 proposed by designer, not reviewed |
| 2 | 2026-12-01 | draft | D3, Q12, B-1 | Q12 resolved: the consent screen is Personal mode, only Gabriel's Google Account; no verification; no seven-day Testing expiry; B-1 narrowed to whether a security assessment still applies in Personal mode when Drive content is stored in Rift | Internal (needs a Workspace or Cloud Identity organization this project is not in). External In Production (restricted-scope verification and a security assessment). External Testing (grants expire in seven days, hostile to serve) | owner, Q12=A (Personal mode) |
