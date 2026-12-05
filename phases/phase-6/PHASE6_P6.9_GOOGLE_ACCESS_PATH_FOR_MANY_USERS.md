# P6.9 Google access path for many users

Status: draft (architecture pass 1, 2026-12-01; implemented pass 2, 2026-12-02). Not reviewed. No D is BINDING. No program sibling, no tickets. Q21 and Q22 were taken as option A when the owner asked for the build; blockers B-16 to B-18 open.
Depends on: [P6.2](PHASE6_P6.2_DRIVE_SOURCE_AUTH_AND_SELECTION.md) (Drive source, D2 credentials, D3 selection, D7 scope), [P6.6](PHASE6_P6.6_OAUTH_TOKEN_PROVIDER.md), [P6.7](PHASE6_P6.7_CONNECTED_ACCOUNTS_AND_TOKEN_VAULT.md), [P6.8](PHASE6_P6.8_HOSTED_CONNECT_FLOW_AND_ACCOUNT_EVENTS.md).
Research: [Google restricted scope and security assessment](indexing/GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md), [Drive auth: service account versus OAuth](indexing/DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md).

## Design explained

P6.2 reads a whole Drive folder with `drive.readonly`. Google treats that scope as restricted. For one owner in Personal mode that is fine; for the public it needs verification and, because Orbit stores the files on a server, an annual third-party security assessment. This unit decides which Google access path the many-user service takes, and says how the single-owner path keeps working beside it. [pass 1]

The decision, in plain terms: the public service starts on `drive.file` with Google's Picker. A user connects, then picks the files to sync in a window that Google provides, and Orbit reads exactly those. The owner's own integration keeps `drive.readonly` in Personal mode, so folder sync works for Gabriel today. A service account stays available, but only where one tenant owns the service account. `drive.readonly` with the security assessment is a later upgrade that the owner can choose if customers insist on whole-folder sync. [pass 1]

## Context and scope

P6.2 D7 fixed `drive.readonly` as the Drive scope; P6.6 D3 fixed Personal mode. Both were correct for one operator. The facts for a public service come from Google's pages ([research note](indexing/GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md)): restricted scopes need verification, an eligible application type and a yearly assessment when data is stored on a server; `drive.file` is non-sensitive and per-file; a service account needs no consent screen. This unit adds to P6.2 by amendment and does not edit it. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** The public service can connect many Google users without a security assessment. [pass 1]
- **G2 —** The owner's own Drive sync keeps working with folder selection. [pass 1]
- **G3 —** The choice can be upgraded later to `drive.readonly` with the assessment without changing accounts, jobs or the vault. [pass 1]

**Non-goals**

- Starting verification or the assessment. This unit only picks the path.
- Folder sync under `drive.file`, which Google's per-file model may not allow (B-16).
- Domain-wide delegation.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Google integrations | Which client, scope and consent audience each integration uses | A name a job's account belongs to | P6.7 D2 |
| Picked-file selection | The set of file ids a user picked, stored per account | A Drive source under an account reads exactly that set | The Drive source (P6.2, P6.3), the vault's account id |
| Picker page | The one Orbit-served page that shows Google's Picker after consent | A user picks files and returns to the host | P6.8 connect flow |

## Decisions and rationale

### D1 — Two Google integrations, not one

The config defines at least two Google integrations. The first, for the owner, uses the Personal-mode project, the `drive.readonly` scope and loopback or hosted consent; it cannot serve other users (Google caps unverified apps). The second, for the public service, uses a separate Google Cloud project in External audience, the `drive.file` scope and, in production, brand verification. An account belongs to exactly one integration, so nothing else in Orbit knows which path an account took. [pass 1]

### D2 — The public path is `drive.file` with the Picker

Under the public integration, a connect (P6.8) ends with a step where the user picks files in Google's Picker, which runs in the browser with the user's short-lived access token. Orbit stores the picked file ids as the account's **selection**. A Drive job under such an account selects by that stored set instead of by a folder root: P6.3's change feed, export, checksum and cursor rules apply to those files. Adding more files means the user opens the Picker again through a reconnect-style session that keeps the account id. This changes P6.2 D3 for these accounts only; the follow-up design of selection by picked ids is a later unit (Q22). [pass 1]

### D3 — `drive.readonly` plus the assessment is a later upgrade

If customers need "sync this folder and what I add later", the owner may switch the public integration to `drive.readonly`. That requires, per Google: restricted-scope verification, an eligible application type (backup and sync, productivity and education, or reporting and security), a public home page and privacy policy that meet the Limited Use rules, and an annual assessment by a Google-approved assessor under CASA, which takes weeks and repeats every 12 months. Nothing in the vault, the connect flow or the account model changes; only the integration's scope and the Drive source's selection mode. [pass 1]

### D4 — A service account is for one tenant only

A service account may serve a deployment where one tenant owns the service account's identity: each user shares a folder with that account and Orbit reads what is shared. It must not be the multi-tenant path, because one service account can read every folder shared with it, so a user who learns another tenant's folder id could name it in their own job and receive that tenant's files. Per-tenant service accounts avoid that but need provisioning per tenant, which this phase does not design. A service-account job does not use accounts or the vault (P6.2 D2). [pass 1]

### D5 — One Orbit-served page hosts the Picker

The Picker is a browser widget that needs an access token and a Picker developer key. The host application must not receive the user's token, so the page that hosts the Picker is served by the connect listener (P6.8), holds a short-lived access token only for that page's lifetime, sends the picked ids back to the same listener, and never logs them with a token. This is the one UI exception to P6.8's non-goal and is Q21's second option. [pass 1]

## Invariants

- **L1 —** The public integration never requests `drive.readonly`, `drive.metadata.readonly` or any other restricted scope. [pass 1]
- **L2 —** An account's selection holds only file ids the user picked in the Picker for that account. [pass 1]
- **L3 —** A job under an account reads only that account's selection. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q21 | Which Google path for the public service? | Facts in the research note; the owner's product need (folders or picked files) is not stated | D2, D3, D4 | Owner gate. A: `drive.file` with the Picker, first (recommended); B: `drive.readonly` with verification and the assessment now; C: service account per tenant |
| Q22 | Accept one Orbit-served Picker page, and design selection by picked ids as the next unit? | A UI is excluded elsewhere in Phase 6 | D2, D5 | Owner gate. A: yes (recommended); B: the host application hosts the Picker and Orbit hands it a short-lived token, which weakens the "no token leaves Orbit" rule |
| B-16 | Whether a folder picked under `drive.file` exposes its children or later files, and what the change feed returns for such an account | Not on the pages read | D2 | A test with a `drive.file` account |
| B-17 | Whether a consumer Google Account may share a folder with a service account and whether the service-owned-data exemption covers shared user files | The exemption page says "doesn't access any user data" | D4 | Google's service-account guide or a test |
| B-18 | Which restricted-scope application type Orbit would claim, and the assessor's fee and queue time | Not stated on the pages read | D3 | Google's verification team, or an assessor quote |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D5, L1–L3, Q21, Q22, B-16–B-18 | First pass: two Google integrations (owner and public), `drive.file` with the Picker as the public path, `drive.readonly` with the assessment as a later upgrade, a service account for one tenant only, one Orbit-served Picker page | D2: `drive.readonly` for everyone now, because it needs verification, an eligible application type and an annual assessment before launch. D4: one service account for all tenants, because one tenant could name another's folder id. D2: the host hosting the Picker with Orbit's token, because it moves a token out of Orbit | owner, t463u (do what Composio or Nango do); D1–D5 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D1, D2, D5, L1–L3 | Implemented on the owner's request (Q21 A, Q22 A). `audience: public` on an integration limits its scopes to the adapter's `publicScopes` (`drive.file`), so L1 is a config error, not a convention. `picker: {api_key_env, app_id}` on a Google integration adds the Picker step to the connect flow (`/connect/pick/:sid`, GET page and POST ids, bound to the consent cookie). The vault stores `selection`, grown only through `Vault.select`, which touches no token. The Drive source takes `picked: true`, reads each stored id with `files.get`, and skips folders and trash. D3 needs no code; D4 is a rule, and no service-account code exists. B-16 stays open: a picked folder is skipped and counted (`skipped_folder`). The Picker page is untested against Google: only the fake Drive and the page's HTML are tested. A selection can grow but not shrink, and connect sessions are still in memory, so a restart ends a Picker step in progress. | | owner request; code written by Claude, not reviewed |
