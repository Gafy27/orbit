# P6.8 Hosted connect flow and account events

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q18 to Q20 and blocker B-15 open.
Depends on: [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md) (provider adapters, dead grants), [P6.7](PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md) (accounts, vault, events), [P5.1](../phase-5/PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md), [P5.2](../phase-5/PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md), [P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md).
Feeds: [P6.9](PHASE6_P6.9_GOOGLE_ACCESS_PATH_FOR_MANY_USERS.md).
Research: [Composio and Nango account models](indexing/CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md), [Google restricted scope and security assessment](indexing/GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md), [Notion public integration OAuth](indexing/NOTION_PUBLIC_INTEGRATION_OAUTH.md).

## Design explained

A user of a host application must be able to click "Connect Drive" or "Connect Notion", approve at the provider, and come back to the host with a working account, with no terminal on the user's side and no token passing through the host's browser code. This unit is the web side of that: a small listener inside `orbit serve` that the host's backend talks to server to server, and that the user's browser visits only for the consent. It also tells the host, by signed events, when an account is connected, dies, recovers or is deleted. It does not store tokens (P6.7) and does not renew them (P6.6). [pass 1]

Follow one connection. The host's backend asks Orbit for a connect session for the Notion integration and owner `org_42:user_7`, naming a return address. Orbit answers with a one-time URL that expires in minutes. The host sends the browser there. Orbit creates a random `state`, a PKCE verifier where the provider accepts one, and a browser-bound cookie, stores the attempt, and redirects to Notion. The user approves. Notion redirects to Orbit's callback with a code. Orbit checks the state and the cookie, trades the code for tokens, asks the adapter who the subject is, creates the account through the vault, and redirects the browser to the host's return address with only an outcome and the account id. The host then reads the account from Orbit with its server key and confirms the owner is the user who is signed in. In parallel Orbit sends the host a signed `account.connected` event. If the grant later dies, the host receives `account.dead`, shows a Reconnect button, and asks for a reconnect session for the same account id. [pass 1]

## Context and scope

[P5.3](../phase-5/PHASE5_P5.3_HEALTH_STATUS_AND_DEPLOYMENT.md) D1 gives serve a status port that is safe because it is loopback by default and token-protected otherwise; it explicitly excludes OAuth consent and TLS. The hosted flow needs a public listener, so it is a separate listener with its own rules and does not widen the status port. TLS terminates at a reverse proxy, as P5.3 assumes. The host application authenticates its own users; Orbit trusts the owner id its backend sends, as Composio and Nango trust theirs. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** A host backend can start a consent for a given owner and integration and learn the result without ever receiving a token. [pass 1]
- **G2 —** A consent cannot be completed by another browser, replayed, or redirected to an address the operator did not allow. [pass 1]
- **G3 —** A host learns reliably, at least once and signed, when an account is connected, reconnected, dead, recovered or deleted. [pass 1]
- **G4 —** Where a provider offers revocation events, Orbit uses them; where it does not, the daily check (P6.6 D5) detects death. [pass 1]
- **G5 —** A dead account is repaired by a reconnect that keeps its id, so jobs resume without edits. [pass 1]

**Non-goals**

- A login system, user accounts or a dashboard inside Orbit. The host owns users.
- A UI beyond the minimal pages the flow needs: an error page and a "you can close this window" page. A file-picker page for one Google path is decided in P6.9 D5.
- Terminating TLS.
- Accepting a token or a refresh token from a host (importing grants).
- Provider webhooks for content changes (Notion events or Drive push); those are source features, not account features.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Connect listener | The public routes, state, PKCE, browser binding, redirect checks, error pages | Start URL and callback that complete a consent | The vault (attempts, accounts), provider adapters |
| Server API | Authentication of the host, sessions, account reads, account delete | Create a session, read an account without secrets, delete, pause | Server API keys from the environment, the vault |
| Event sender | The outbox, signing, retries, de-duplication ids | Signed at-least-once events to the host's URL | The vault's event rows, an HTTP client with P4.1 retry rules |
| Revocation receiver | Verifying and mapping Google's security events | Marks accounts dead on a provider event | The vault's token fingerprint lookup; Google's signing keys |
| Serve loops | When the daily check and the event sender run | Nothing visible beyond status lines | P5.1 scheduler, P5.2 shutdown |

## Decisions and rationale

### D1 — A separate connect listener, off unless configured

`orbit serve` starts the connect listener only when the config names a connect section: a bind address and port, the public base URL (which every redirect URI is built from), and the allowed return origins. It is not the status port, shares no routes with it and has no health endpoint of its own beyond what the status port offers. The public base URL must match the redirect URIs registered at each provider exactly; `orbit check` prints the redirect URI each integration needs, one per integration, and warns if the base URL is not https outside loopback. When the listener is off, none of D2 to D9 runs. [pass 1]

### D2 — The server API is authenticated by server keys, never by a browser

The host's backend calls these routes with a server key from the environment (up to two keys at once, so a key can be rotated without a gap). A key never appears in a URL, a log or a browser. The routes:

| Route | Purpose |
|-------|---------|
| Create connect session | Input: integration name, owner, return address, optional account id for a reconnect. Output: a one-time start URL and its expiry |
| Read account | One account by id: integration, owner, subject label, granted scopes, status, reason, times. No token, no fingerprint |
| List accounts | Filter by owner, integration or status; same fields |
| Pause and resume account | Sets disabled and active |
| Delete account | Revokes at the provider, removes the row (P6.7 D9) |
| Read events | Page through account events, for a host that missed a delivery |

A server key can act for any owner, as a project key does at Composio, so it must stay on the host's backend. Keys are compared in constant time, are not stored in Orbit's database, and each call is logged with the key's position (first or second), not its value. Every route that takes an account id also takes the owner from the caller and refuses a mismatch, so a host bug that mixes up users fails closed. [pass 1]

### D3 — The consent flow: session, start, callback

A connect session lives for a short time computed inside Orbit (minutes, not a knob) and is used once. The start URL carries an unguessable session id and no secrets. Starting does five things: it creates a random `state` of at least 256 bits, stores only its hash with the attempt; it creates a PKCE verifier when the provider adapter says PKCE is accepted, stores it encrypted, and sends the S256 challenge; it sets an HttpOnly, Secure, SameSite=Lax cookie that holds a second random value bound to the attempt, so that only the browser that started can finish; it redirects to the adapter's authorization URL; and it records the attempt as started. [pass 1]

The callback accepts a code and a state, or an error. It looks up the attempt by state hash, requires the cookie, requires that the attempt is unused and unexpired, and marks it used in the same step as the lookup so a replay finds nothing. A missing or mismatched state or cookie shows a generic error page and stores nothing. On success it exchanges the code (with the verifier when used), asks the adapter for the granted scopes and the subject, fails with `scope_missing` if a required scope was not granted (Google's granular consent allows that), creates or updates the account through the vault, and redirects. A denial or provider error redirects with an outcome of `denied` or `error` and no provider text. Abandoned attempts are deleted when they expire. [pass 1]

### D4 — Provider-specific request shape lives in the adapter

The adapter decides the authorization URL parameters: for Google, offline access, an explicit consent prompt where a refresh token must be forced, and the exact scopes; for Notion, the owner parameter set to user. It also decides whether to send PKCE (B-11) and whether to ask Google to re-consent on a reconnect (B-12). The listener never branches on a provider name. [pass 1]

### D5 — The browser returns to the host with an outcome, and the host verifies by reading

The return address must belong to an origin the operator allowed for that integration; anything else is refused when the session is created, which prevents an open redirect. The return carries the session id, an outcome (`success`, `denied`, `error`), and on success the account id. These values are hints for the page the user sees, not proof. The host must read the account with its server key and check that its owner is the user signed in at the host before storing the id, as Composio's custody guide advises; the signed event (D7) is the authoritative result. [pass 1]

### D6 — Reconnect keeps the account id and checks the subject

A reconnect session names an existing account. Its consent uses the adapter's reconnect parameters. On success the vault updates the same account: new tokens, status active, reason cleared, version up, and a `account.reconnected` event. If the provider reports a different subject than the account's (the user signed in as another Google Account), the callback refuses with `subject_mismatch` and changes nothing, because that account's jobs and cursors belong to the first subject (Q19). An account that is not dead can also be reconnected, for example to add a scope. [pass 1]

### D7 — Signed, at-least-once events to the host

Each status change writes an event row in the same transaction (P6.7 L4): connected, reconnected, dead, recovered, paused, resumed, deleted. A sender reads the outbox and posts each event to the host's event URL (from the config) with an event id, the account id, the owner, the integration, the status and reason, and a time. It signs the body with an HMAC key from the environment, in a header the host verifies, as Nango does. A non-2xx answer is retried with backoff and the event stays in the outbox; the event id lets the host de-duplicate. Events carry no token, no email and no fingerprint. A host that missed events can read them through the server API. Only one serve process sends at a time, using the same lease row mechanism as a refresh. [pass 1]

### D8 — Provider revocation events, where the provider offers them

Google offers Cross-Account Protection. When the operator enables it, the connect listener has a receiver route that verifies each signed event against Google's published keys and the integration's client id, ignores a duplicate by its unique event id, and acts: for a token-revoked event, find the account by the refresh-token fingerprint (the events name a token by prefix or double SHA-512 hash) and mark it dead with `revoked_by_provider_event`; for tokens-revoked or account-disabled, mark the matching accounts dead with the matching reason; for account-enabled, run a refresh check on the matching accounts. Matching an event that names a person, not a token, needs Google's account id (`sub`), which the Google adapter can learn only if its request includes the `openid` scope; token-revoked events match by fingerprint and need no extra scope. Google says events can be missed if the receiver is down for long, so this is an accelerator, never the only detection (B-15). Notion's webhook event list has no revocation event, so Notion relies on the daily check and on use. [pass 1]

### D9 — Limits that protect the listener

Starting a connect session, completing a callback and calling the server API are each rate limited by amounts Orbit computes (per integration and per owner for sessions; per source address for the callback). An owner has at most a small number of unfinished attempts; a new one expires the oldest. Pages return the same message for an unknown, expired or reused state so an attacker learns nothing. Request bodies are size-capped. None of these is a config knob. [pass 1]

## Invariants

- **L1 —** No route returns a token, a refresh token, a fingerprint, a PKCE verifier, a state value or a server key. [pass 1]
- **L2 —** An attempt completes at most once, only with its own state and its own browser cookie, and only before it expires. [pass 1]
- **L3 —** A browser is never redirected to an origin the operator did not allow for that integration. [pass 1]
- **L4 —** Every account status change reaches the event outbox, and the host can read it through the API even if every delivery failed. [pass 1]
- **L5 —** The connect listener being down never stops jobs from running or refreshing. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q18 | One server key for every host route, or separate keys for creating sessions and for reading and deleting? | Composio offers scoped keys; Nango scopes keys by capability | D2 | Owner gate. A: one key set in v1, two keys for rotation (recommended: one host backend); B: scoped keys now |
| Q19 | A reconnect that returns a different provider subject: refuse or replace? | A different subject means different data | D6 | Owner gate. A: refuse with `subject_mismatch` (recommended); B: allow and reset the account's cursors |
| Q20 | Build the Google security-event receiver in v1? | It needs the RISC API, a service account with the RISC admin role and acceptance of Google's RISC terms; the daily check already detects death within a day | D8 | Owner gate. A: leave it out of v1 and rely on the daily check (recommended); B: build it with the first hosted release |
| B-15 | Exact handling of Google's token-revoked identifiers, whether the `openid` scope is acceptable for matching by account id, and whether the receiver works for a project in a given audience | The security-event page was read once; no receiver was registered | D8 | A registered receiver in a test project |
| B-11, B-12 | PKCE support and re-consent behavior per provider | See P6.6 | D3, D4, D6 | See P6.6 |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G5, D1–D9, L1–L5, Q18–Q20, B-15 | First pass: a separate connect listener, a server-to-server API with server keys, a session, start and callback flow with state, PKCE where accepted and a browser-bound cookie, return to an allowed origin with a verify-by-read rule, reconnect that keeps the id, signed at-least-once events through an outbox, optional Google security events, computed abuse limits | D1: adding the routes to the status port, which would widen a loopback-by-default surface. D3: putting tokens or the account id in a long-lived link, which makes a link a credential. D5: trusting the return parameters, which Composio's guide says are not proof. D7: exactly-once delivery, which needs a handshake no host offers. D8: Notion webhooks as a revocation source, because the event list has none | owner, t462u/t463u (multiple connected accounts the way Composio and Nango do it); D1–D9 proposed by designer, not reviewed |
