# How Composio and Nango model connected accounts

**Kind:** synthesis
**Source:** Composio and Nango official documentation, retrieved 2026-12-01 (URLs under Technical references); no account was created and no call was made to either service
**Concerns:** Phase 6 objective: one Orbit server holds many users' OAuth grants for Google Drive, Notion and other providers, and jobs name the grant they run as (P6.6 to P6.9)
**Verdict axis:** proposal
**Status:** draft

**Question:** How do Composio and Nango name and store a user's connection to a provider, how do they separate the provider app from the user's grant, how do they connect users, and what do they do when a grant dies?

## Answer in plain language

Both products split the problem into two records. The first record describes how an app talks to a provider: which OAuth client, which scopes. Composio calls it an **auth config** (identifier `ac_...`; older material calls it an "integration"). Nango calls it an **integration** (its `unique_key`, also written `provider_config_key`). The second record is one user's grant under that first record. Composio calls it a **connected account** (`ca_...`). Nango calls it a **connection** (a `connectionId`). The second record holds the encrypted tokens, and the provider app never changes when a user connects.

Both products tie the grant to the end user through an identifier that the host application supplies. Composio uses a `user_id` that the host chooses and recommends a stable database id, never an email address. Nango uses **tags** on the connection, such as `end_user_id` and `organization_id`, set when the host creates a connect session. In both, the host's backend, not the browser, decides who the user is.

Both products connect a user through a hosted page that the host's backend asks for. Composio returns a **Connect Link** (`redirect_url`). Nango returns a short-lived **connect session** token (30 minutes). The user signs in at the provider, the product stores the tokens, and the host learns the result from a status read (Composio) or a signed auth webhook (Nango). Neither product hands the host the refresh token by default.

Both refresh tokens for the host, mark a grant as unusable when the provider refuses the refresh, and tell the host so that it can ask the user to reconnect. Composio moves the account to `EXPIRED` and can send a `composio.connected_account.expired` webhook event. Nango sends an auth webhook with operation `refresh` and `success: false`, retries on its normal cycle, sends a recovery webhook if a later refresh works, and answers HTTP 424 `invalid_credentials` once it has stopped retrying. Reconnecting keeps the identity of the record: Nango's reconnect session keeps the `connectionId`.

## Why it matters for this project

Orbit's P6.6 pass 2 stored one grant per named credential in a local file, for one operator. A SaaS needs many grants, each owned by a different end user, each renewed on its own, each able to die without touching the others. The two products show a shape that works: an integration record (the OAuth client), an account record (one user's grant), an owner id from the host, a hosted connect flow started server to server, and events on death and recovery. The vocabulary below maps onto Orbit's draft P6.7 and P6.8. Where the products differ, the Orbit design says which side it follows.

## How it works

One example, in Orbit's words, using the shapes both products document. The host application has a signed-in user, `user_7` of `org_42`. The host's backend asks the connect service for a session for the Notion integration and passes the owner id (Composio: the `user_id`, for a B2B agent often `org_42:user_7`; Nango: tags `end_user_id` and `organization_id`). The service returns a URL. The host sends the browser to that URL. The user approves at Notion, and the service stores the tokens under a new account id. The host then reads the account (Composio: `GET connected_accounts/{id}`) or receives a signed webhook (Nango: `auth`, `creation`, with the tags). The host stores the account id next to its own user record. Later the host asks to act "as" that account id. When Notion refuses a refresh, the account is marked dead and an event reaches the host. The host shows a Reconnect button, which starts a reconnect session for the same account.

## Key findings and evidence

| Topic | Composio | Nango |
|-------|----------|-------|
| Provider-app record | Auth config (`ac_...`): how a toolkit authenticates, method, scopes, credentials. "Integration" is listed as an old term for it. Either Composio-managed OAuth app or your own custom app | Integration, identified by `unique_key` (also called `provider_config_key`); created with `credentials` of type Nango-managed or your own app |
| Grant record | Connected account (`ca_...`): "One user's credentials for one auth config"; stores the `user_id` it was created for; the user id of an existing account cannot be changed | Connection (`connectionId`); carries tags, `connection_config` and `metadata`; tags link it to your user, organization or workspace |
| End-user identity | `user_id` chosen by the host; use a database id; avoid email; never `default` in production; for tenants use a prefixed id such as `org_42:user_7` | Tags, keys normalised to lowercase, typically `end_user_id`, `end_user_email`, `organization_id`; tags are for identifiers, not secrets |
| Several grants per user | Allowed; a `connected_account_id` pins one; the SDK has an `allow_multiple` check, the API does not block duplicates | A connection per `connectionId`; reconnect keeps the id; delete-and-recreate loses stored data, so reconnect is preferred |
| Connect flow | Hosted Connect Link with `redirect_url`; optional `callback_url`; link stays `INITIATED` until it expires or the user finishes | Connect session token, 30 minutes, created with tags and `allowed_integrations`; hosted Connect UI or headless; custom callback URL by a 308 redirect on your domain |
| Result to the host | Poll the account status, or use an OAuth callback verifier that redirects to your app so you can confirm who completed consent; callback query parameters are not proof of ownership | Auth webhook `creation` with `connectionId` and tags; verify `X-Nango-Hmac-Sha256`; webhooks retried twice with exponential backoff, 20 second timeout |
| Token storage | Encrypted at rest with AES-256-GCM; used server side; responses redact credentials; customer-managed keys and bring-your-own-cloud as deployment options | AES-256-GCM at the application layer with a fresh 12-byte nonce and a 16-byte tag; envelope encryption with a data key wrapped by AWS KMS; SOC 2 Type II |
| Refresh | Automatic before expiry | Automatic before expiry and at least once every 24 hours, so inactivity does not revoke the token; `force_refresh` option on the get call |
| Dead grant | Status `EXPIRED`; event `composio.connected_account.expired`; other statuses seen in docs: `INITIATED`, `ACTIVE`, `FAILED`, `INACTIVE`, `REVOKED`; reconnect by a new link | Auth webhook `refresh` with `success: false`; recovery webhook with `success: true`; stops retrying after several consecutive days; get call answers 424 `invalid_credentials`; reconnect session keeps the id |
| Isolation | Project then `user_id`; a session sees only its user's private accounts; sharing needs an explicit access-control list; the host must derive the user id on the server | Separate environments with separate credentials and connections; access through an API key held by the host's backend |
| Provider revocation events | Not described on the pages read; relies on refresh failure | Not described on the pages read; relies on refresh failure |
| Managed OAuth apps | Offered; shared across customers; shared provider rate limits; own app needed for own branding and extra scopes | Offered; fixed scopes; provider webhooks need your own app; if a provider revokes a managed app every connection on it stops |

Lifecycle words differ but map cleanly: Composio `INITIATED` is a connect attempt, `ACTIVE` is usable, `EXPIRED` and `REVOKED` need a new grant. Nango creates the connection only after success, so it has no pending state.

## Limits and unknowns

Only official documentation was read. Nothing was executed, and no account exists at either service. Composio's connected-account guide page that was retrieved is marked legacy; the current authentication and custody pages were used for the statuses and the isolation rules. The full list of Composio connection statuses was not found on one page; the five names above come from two pages. Neither product states a rule about running more than one process against the same account, so the single-flight design in P6.6 and P6.7 is Orbit's own. Neither product's pages read describe provider revocation events such as Google's Cross-Account Protection, so that part of the Orbit design rests on the Google note.

## Research recommendation

**Recommendation:** adapt. Borrow: an integration record separate from the grant record; an owner id that only the host's backend sets; a hosted connect flow started server to server with a short-lived session; account ids that stay stable across reconnect; signed events for connected, dead, recovered and deleted; a daily refresh so inactivity does not kill a grant; tokens that never leave the service in any read call.
**Considered:** adopt a hosted connector service instead of building the vault. That is a build-or-buy question for the owner, not a research answer, and it is raised in P6.7 as Q14.
**Why / consequences:** the borrowed shape is small, matches P6.6's seam, and keeps Orbit able to run on one host with Postgres. The cost is that Orbit now owns key custody, which both products treat as their main security job.
**Do not copy:** Composio's identity rule that the user id is whatever the host passes, with the project API key able to act for any user: Orbit's server API key can do the same, so the key must stay on the host backend (P6.8 D2). Do not copy Nango's managed OAuth apps or Composio's shared apps; Google's verification and security assessment apply to whoever owns the OAuth client.

## Technical references

### Source documentation

- https://docs.composio.dev/docs/authentication.md (user ids, connected accounts, connection lifecycle, webhook event name), retrieved 2026-12-01.
- https://docs.composio.dev/docs/authentication/session-cant-find-account.md (project, auth config, connected account, session, statuses), retrieved 2026-12-01.
- https://docs.composio.dev/docs/authentication/custom-app-vs-managed-app.md (managed and own OAuth apps), retrieved 2026-12-01.
- https://docs.composio.dev/docs/security/token-custody.md (encryption, redaction, isolation, deployment options), retrieved 2026-12-01.
- https://docs.composio.dev/docs/b2b-agents.md (member-owned and workspace-owned ids), retrieved 2026-12-01.
- https://docs.composio.dev/docs/authenticating-users/manually-authenticating (Connect Link flow and status values), retrieved 2026-12-01.
- https://docs.composio.dev/docs/auth-configuration/connected-accounts (legacy page: duplicates, refresh deprecated), retrieved 2026-12-01.
- https://nango.dev/docs/guides/auth/overview.md, https://nango.dev/docs/guides/auth/setup.md, https://nango.dev/docs/guides/auth/connection-tags-configuration-metadata.md, retrieved 2026-12-01.
- https://nango.dev/docs/guides/auth/token-refreshing.md, retrieved 2026-12-01.
- https://nango.dev/docs/guides/platform/webhooks-from-nango.md (operations, signature, retries), retrieved 2026-12-01.
- https://nango.dev/docs/guides/platform/security.md (encryption, key management), retrieved 2026-12-01.
- https://nango.dev/docs/reference/backend/http-api/connect/sessions/create.md, .../reconnect.md and .../connections/get.md, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Nango token-refreshing page | What a refresh failure, a recovery and a stop look like |
| Composio authentication page, "Connection lifecycle" | Which status means "user must reconnect" |
| Composio token-custody page, "How user isolation works" | Who must derive the user id, and what the host must verify after connect |

### See also

- [OAUTH_CONSENT_AND_TOKEN_REFRESH.md](OAUTH_CONSENT_AND_TOKEN_REFRESH.md), for Google's desktop flow and refresh-token death.
- [GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md](GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md) and [NOTION_PUBLIC_INTEGRATION_OAUTH.md](NOTION_PUBLIC_INTEGRATION_OAUTH.md), for the two providers in this phase.
