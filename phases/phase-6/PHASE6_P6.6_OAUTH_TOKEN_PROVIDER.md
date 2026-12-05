# P6.6 OAuth token provider

Status: DONE (architecture pass 3, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q13 (moved to [P6.7](PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md)) and blockers B-1, B-9, B-10, B-11, B-12, B-13 open. Resolves P5.3 Q7 and P6 Q2.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P5.2](../phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md), [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md), [P6.7](PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md).
Feeds: [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md), [P6.8](PHASE6_P6.8_HOSTED_CONNECT_FLOW_AND_ACCOUNT_EVENTS.md), and any later OAuth source.
Research: [consent and token refresh](indexing/OAUTH_CONSENT_AND_TOKEN_REFRESH.md), [Composio and Nango account models](indexing/CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md), [Notion public integration OAuth](indexing/NOTION_PUBLIC_INTEGRATION_OAUTH.md).

## Design explained

A long-running job that acts as a person needs a grant that was obtained once, is stored safely, and is renewed without that person present. Orbit may now hold many such grants, one per connected account, each owned by a different user. This unit is the module that does only the renewing and the judging: callers name an account id, ask for a valid access token, and learn when that account's grant is dead. They never see a refresh token, a consent URL, or how the grant is stored. Where grants are stored is [P6.7](PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md). How a user creates a grant on a hosted server is [P6.8](PHASE6_P6.8_HOSTED_CONNECT_FLOW_AND_ACCOUNT_EVENTS.md). [pass 3]

Take two users of a hosted Orbit. Ana connected Drive and Notion; Ben connected Drive. Three jobs run in `orbit serve`: Ana's Drive job, Ana's Notion job and Ben's Drive job. Each job names its account id. Ana's Drive access token has a minute left, and two of her Drive jobs ask for it at once: one refresh happens and both use the result. Ben revokes the app in his Google settings. His next refresh is refused, his account is marked dead, his job fails with class `auth`, status says "reconnect needed" for his account id, and an event goes to the host application. Ana's three jobs do not notice. Ben reconnects through the hosted page; the account id stays the same, the dead flag clears, and his job resumes from its checkpoint. [pass 3]

## Context and scope

[P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) decides that a Drive job defaults to a user OAuth grant and keeps a service account as an alternative. [P4.1](../phase-4/PHASE4_P4.1_API_SOURCE_CONTRACT.md) designed API sources around a static token from the environment; this unit is the listed amendment that adds OAuth refresh as a shared option. [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) Q7 asked whether Orbit should refresh OAuth tokens; this unit answers yes. A service-account job does not use this module. [pass 3]

## Goals and non-goals

**Goals**

- **G1 —** A job names a connected account and always gets a valid access token for it, or a dead-grant error. [pass 3]
- **G2 —** A refresh token never appears in the config, the repository, a log line, a commit message, the status body or a job's process environment. [pass 1]
- **G3 —** Jobs, threads and serve processes that share an account perform at most one refresh at a time for it. [pass 3]
- **G4 —** A dead grant fails only the jobs of that account, with class `auth`, is visible on the status path, and says how to reconnect. It does not take the serve process down. [pass 3]
- **G5 —** Google and Notion are supported through one seam, including a provider that replaces the refresh token on every refresh. [pass 3]
- **G6 —** One operator can still run Orbit alone, with a local consent command and a file store, and no database. [pass 3]

**Non-goals**

- Where grants are stored, how they are encrypted and how keys rotate (P6.7).
- The hosted connect pages, the server API and the events (P6.8).
- Which Google scope a public service should request (P6.9).
- The device authorization grant for Drive (D2).
- Domain-wide delegation or impersonating Workspace users.
- Renewing a dead refresh token without a person.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Token provider | Access-token lifetime, refresh, rotation-safe saves, the single-flight rule, the dead-grant verdict | A valid access token for an account id, or a dead-grant error | The vault (P6.7), for tokens and the lease; a provider adapter, for the token endpoint |
| Provider adapter | One provider's authorize URL, code exchange, refresh, revoke, introspect and account-subject lookup, and its error vocabulary | Nothing to callers; the provider and the connect flow use it | The provider's endpoints |
| `orbit auth` (dev mode) | The loopback consent for one operator | A stored local account, or a clear failure; no token printed | A Desktop-app client, a provider adapter, the file vault |
| Serve status | A secret-free view of per-account grant health | "ok", "expiring soon", or "dead, reconnect needed" with the account id | P5.3 D1 |

## Decisions and rationale

### D1 — A token-provider seam keyed by account id

A token provider has three duties, and no others:

| Duty | Meaning |
|------|---------|
| Get | Return a valid access token for an account id, refreshing first if the current one is at or near expiry. |
| Recover | After a caller received a 401 from the API, refresh once and return a new access token, or declare the grant dead. Two Recover calls for the same 401 window share one refresh (D6). |
| Check | Say whether the account exists and whether its grant is usable. Writes nothing, prints no secret. This is what `orbit check` and the status path call. |

The account has an id, an integration and a status, all held by the vault. Callers never pass a refresh token, never set a timeout for refresh, and never implement backoff for the token endpoint themselves; the provider does. Obtaining a grant is not a duty of this seam: the loopback command (D2) and the hosted flow (P6.8) each create an account through the vault. [pass 3]

### D2 — `orbit auth` is the single-operator mode, and it uses the loopback redirect

`orbit auth <integration>` is the local consent command. It is not part of `orbit serve` and not part of `orbit run`. It creates or updates one account in the file vault (P6.7 D10) whose id is `local:` followed by the integration name. It may run on a different machine from the serve host if the resulting file and the encryption key reach the serve host's state volume. [pass 3]

Two flows were compared against Google's pages ([research note](indexing/OAUTH_CONSENT_AND_TOKEN_REFRESH.md)). The device flow is rejected for Drive because it cannot request `drive.readonly`. The loopback redirect is used: [pass 3]

- The OAuth client is a Desktop app. The client id, and the client secret if the console issued one, are named by environment variable or file reference, never stored in the config as values. The command always uses PKCE with the S256 method.
- Orbit listens on `http://127.0.0.1` at an unused port, never `localhost`, and never the deprecated out-of-band redirect.
- It opens the system browser when one is available; otherwise it prints the authorization URL and waits.
- The authorization request includes a state value that must match on the redirect. If the response has no refresh token, the command fails and says so (B-10).
- It prints the account's subject label (for Google the email) and that the account is ready. It never prints an access token, a refresh token, a code, or a verifier.

On a headless serve host the operator either runs the command on a machine with a browser and copies the encrypted file, or forwards the loopback port. `orbit check` warns when a config that has a connect listener (P6.8) also names a `local:` account, because the file vault has no per-user ownership. [pass 3]

### D3 — Scope choice belongs to the integration; the owner's own integration is Personal mode

The scope is part of the integration (P6.7 D2) and is chosen by the source's needs ([P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) D7, [P6.9](PHASE6_P6.9_GOOGLE_ACCESS_PATH_FOR_MANY_USERS.md)). This unit requests whatever the integration names and refuses to start dev-mode consent for a scope the loopback flow cannot obtain. [pass 3]

The owner's own Google integration keeps the consent screen in Personal mode, limited to the creator's Google Account (Gabriel): no app verification, no seven-day Testing expiry. That mode cannot serve other users; a hosted, many-user integration is a separate Google project and a separate integration (P6.9 D1). Whether a security assessment still applies to a Personal-mode app that writes Drive content to Rift remains B-1. [pass 3]

### D4 — Grants live in the vault

The token provider reads and writes grants only through the vault interface (P6.7 D5): load, compare-and-set save, lease, mark dead, mark active. It does not know whether the vault is a file or Postgres. The vault is not the P1.3 job checkpoint. Losing a grant does not lose a Drive cursor; it only needs a reconnect. [pass 3]

### D5 — Refresh before expiry, once after a 401, and once a day

Get refreshes when the access token is missing, or when its remaining lifetime is shorter than a margin the provider computes (a few minutes; not a knob). A successful refresh replaces the access token and, when the provider returned one, the refresh token, in one compare-and-set save. [pass 3]

When a provider replaces the refresh token on every refresh (Notion does; see the research note), the new refresh token is saved before the new access token is used. If the save fails, the provider keeps the new pair in memory, keeps holding the lease, and retries the save with backoff until it succeeds or the process is told to stop. A shutdown during that window logs the account id, marks nothing dead, and accepts that the account may need a reconnect; the cost is recorded in L3. [pass 3]

When a caller gets a 401, it calls Recover, which refreshes once or joins an in-flight refresh, and the caller retries once. A second 401 or a refused refresh means a dead grant (D7). Transient errors on the token endpoint (5xx, timeout, 429) use the P4.1 backoff family and never mark a grant dead. [pass 3]

An account that no job has refreshed in 24 hours is refreshed by a daily check in `orbit serve`, so an idle account is not left to die from inactivity (Google revokes after six months unused; Nango refreshes daily for the same reason) and so a dead grant is noticed before a job needs it. The check is a refresh; it needs no extra provider call. [pass 3]

### D6 — One refresh at a time per account, across jobs and across processes

Within a process, an account's refreshes go through one in-memory gate shared by every job that names it. Across processes, the vault's refresh lease (P6.7 D8) makes one process the refresher; a process that does not hold the lease waits a short, jittered time and reads the account again. If the stored version has changed, it uses the newer tokens and does not refresh. Accounts do not block each other. A one-shot `orbit run` takes the lease the same way. [pass 3]

### D7 — A dead grant is per account, class `auth`, visible, and cleared by a reconnect

These events mark an account dead: a refresh refused as `invalid_grant` or as revoked, and a 401 that remains after one recovery. A refusal counts only if the refresh used the version of the tokens that is still stored; a refusal on a superseded version means another process already refreshed, so the provider re-reads and uses the newer tokens instead. Other causes Google documents for a dead refresh token (user revocation, six months unused, token limits, admin policy, time-limited access) are not classified further than the token endpoint says. [pass 3]

- The jobs that name the dead account fail with class `auth`, exit 1 under `orbit run`, and use the P5.2 backoff under `orbit serve`. They do not call the token endpoint again until a reconnect or a provider event restores the account. Jobs of other accounts are unaffected, including other accounts of the same owner.
- The status path (P5.3 D1) shows each dead account with its id, integration, reason and a reconnect instruction: for a `local:` account the exact `orbit auth` command, for a hosted account "reconnect through the host application" and the account id. It shows no email, no owner id and no token. Health and ready do not fail.
- The vault emits an account event (P6.8 D7), and the account's status changes to dead in the vault, so every serve process sees it.
- A later successful Get, or a completed reconnect, clears the dead flag and the backoff, and emits a recovered event. [pass 3]

`orbit auth` and a hosted reconnect may run while serve is up. The next Get sees the new grant. A change to the encryption key ring or to an integration's client still needs a restart (P5.3 D3). [pass 3]

### D8 — This resolves P5.3 Q7 and P6 Q2, as a listed amendment

Orbit refreshes OAuth grants through this provider. A static token or API key from the environment remains the path for sources that do not use OAuth: Firecrawl, and a Notion internal integration that uses an integration secret. A Notion public integration uses an account. The amendment is listed in the [phase plan](../README.md) and the [Phase 6 README](README.md); the text of P5.3 and the Phase 4 specs is not edited. [pass 1]

### D9 — Provider adapters carry every provider quirk

A provider adapter has these duties, so that the token provider, the dev command and the hosted flow stay provider-free: build the authorization request (including whether it accepts PKCE, whether it needs an offline-access parameter, and any forced re-consent on reconnect), exchange a code, refresh (and say whether the provider replaces the refresh token), revoke, introspect where the provider has it, read the account's subject (a stable provider-side id plus a label), report which scopes were actually granted, and map the provider's error codes onto "transient", "refused" and "other". Google and Notion are the two adapters in this phase. A provider with no adapter cannot be configured. [pass 3]

| | Google | Notion |
|--|--------|--------|
| Replaces refresh token on refresh | Not stated in the pages read; the adapter keeps whatever comes back | Yes |
| Offline access | Needs `access_type` offline on the request | Not applicable |
| Granted scopes | May be fewer than requested (granular consent); the adapter reports them and the connect fails if a required scope is missing | Not applicable; the user chooses pages |
| Revoke | `https://oauth2.googleapis.com/revoke` | A revoke endpoint exists |
| Death signal | `invalid_grant` on refresh; optional RISC events (P6.8 D8) | Failed refresh or call; no event |

PKCE is sent only when the adapter says the provider accepts it (B-11). [pass 3]

### D10 — A job names an account by id

A source's config holds one `account` field: an account id from the vault, or `local:` and an integration name for dev mode. It holds no token and no credential name. Two jobs may name the same account and then share one grant, one refresh and one lock. The account's integration must match what the source needs (a Drive source needs a Google Drive integration); `orbit check` verifies that, and verifies that the account exists and is active, without printing secrets. The account id is part of the job's checkpoint identity, so pointing a job at a different account starts a fresh cursor and says so. How many accounts' jobs a config can express (a job per user, at scale) is Q15 in P6.7. [pass 3]

## Invariants

- **L1 —** A refresh token is never written to the config, the repository, a log line, a commit message, or a status or health body. [pass 1]
- **L2 —** For a given account, at most one refresh is in flight across all processes that use the same vault. [pass 3]
- **L3 —** A dead account never causes the serve process to exit, never moves any job's checkpoint, and never affects another account's jobs. For a provider that replaces the refresh token, a crash between the provider issuing the new pair and the vault saving it can force a reconnect; no other failure may. [pass 3]
- **L4 —** An account is marked dead only when a refusal is for the version of the tokens still stored. [pass 3]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-1 | Whether a security assessment still applies when the Personal-mode app stores Drive content in Rift | Official pages exempt personal use from verification; the assessment is described as part of restricted-scope verification | D3 | Confirm against the current verification page for Personal mode |
| B-9 | Whether a new Desktop-app client already authorizes every loopback URI of the documented form, or the operator must register the URI | The native-app page requires an exact match with an authorized URI | D2 | Try one Desktop-app client; if Google returns `redirect_uri_mismatch`, print how to register `http://127.0.0.1:port` or use a fixed port |
| B-10 | Whether the desktop request must include an offline-access parameter to receive a refresh token | The installed-app parameter table omits `access_type`; other pages say offline access | D2 | One consent; the command fails clearly when no refresh token is returned |
| B-11 | Which providers accept PKCE on a server-side client: Google's web-server page read does not describe it, and Notion's pages do not either | Pages read | D9 | One test per provider, or the adapter sends none |
| B-12 | Whether Google needs `prompt=consent` to return a refresh token again on reconnect | The web-server page says a refresh token comes on the first code exchange | D9, P6.8 D6 | One reconnect test |
| B-13 | Notion's access-token lifetime, refresh-token lifetime and the error body for a refused refresh | Not on the pages read | D5, D7, D9 | A test integration, or Notion's token reference |

Q13 (the shape of an external-secret option) now lives in P6.7, because it applies only to the file vault.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G4, D1–D8, L1–L3, Q12, Q13, B-9, B-10 | First pass: a shared token-provider seam, `orbit auth drive` with the loopback redirect and PKCE, an encrypted store on the state volume (mode 600, key from an environment variable) plus an external-secret option, refresh before expiry and once after a 401, one refresh at a time per credential, dead grants as class `auth` visible on status, resolving P5.3 Q7 and P6 Q2 | D2: the device flow for Drive, because Google's allowed-scope list omits `drive.readonly`. D2: the deprecated out-of-band redirect. D3: `drive.file` as the default Drive scope, which cannot walk an existing folder without a picker. D5: refreshing on every request, which wastes quota. D7: failing the health path when a grant dies, which would fight job isolation and a liveness probe | owner, t448u/t449u (OAuth with automatic token renewal for Drive); D1–D8 proposed by designer, not reviewed |
| 2 | 2026-12-01 | draft | D3, Q12, B-1 | Q12 resolved: the consent screen is Personal mode, only Gabriel's Google Account; no verification; no seven-day Testing expiry; B-1 narrowed to whether a security assessment still applies in Personal mode when Drive content is stored in Rift | Internal (needs a Workspace or Cloud Identity organization this project is not in). External In Production (restricted-scope verification and a security assessment). External Testing (grants expire in seven days) | owner, Q12=A (Personal mode) |
| 3 | 2026-12-01 | draft | G1, G3–G6, D1–D7, D9, D10, L2–L4, B-11–B-13; Q13 moved to P6.7 | Many accounts: the seam is keyed by account id; the store moves to P6.7 (vault interface, file and Postgres backends); `orbit auth` becomes the single-operator mode; refresh is rotation-safe and has a daily check; single flight spans processes through the vault lease; death is per account with a version rule; provider adapters (Google, Notion) carry quirks; jobs name an account id. Hosted consent moves to P6.8 | D1: one global token cache per process, which breaks across `orbit serve` instances. D5: refreshing only on use, which lets idle accounts die from inactivity. D6: a database transaction held open across the token request, which holds a connection during a network call and fails behind pooled connections. D7: marking dead on any `invalid_grant`, which would kill an account after a lost lease race on a rotating provider | owner, t462u/t463u (multiple connected accounts the way Composio and Nango do it); D1–D10 proposed by designer, not reviewed |
