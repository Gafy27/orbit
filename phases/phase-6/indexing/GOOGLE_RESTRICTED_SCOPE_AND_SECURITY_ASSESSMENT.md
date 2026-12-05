# What Google requires to serve many users with Drive access

**Kind:** module
**Source:** Google's published pages on OAuth 2.0, app verification, Drive scopes, the Google Picker, Cross-Account Protection and the App Defense Alliance CASA site, retrieved 2026-12-01 (URLs under Technical references); nothing was run against Google
**Concerns:** Phase 6 objective: a hosted Orbit serves many Google users' Drive folders (P6.8, P6.9); which access path Google lets a public service use
**Verdict axis:** proposal
**Status:** draft

**Question:** If many Google Accounts connect their Drive to one Orbit server, what must the service pass with `drive.readonly`, what changes with `drive.file` and the Picker, and when does a service account fit?

## Answer in plain language

Google sorts every scope as non-sensitive, sensitive or restricted. `drive.readonly` ("View and download all your Drive files") is **restricted**. An app that serves the public with a restricted scope must pass Google's restricted-scope verification. Because Orbit would copy Drive content to a server (Rift), it would also need an **annual third-party security assessment**, run under the App Defense Alliance's CASA framework by a Google-approved assessor. Google says this can take several weeks. It also says only certain application types may use restricted Drive scopes: backup and sync, productivity and education, and reporting and security. The one-person case Gabriel runs today is covered by the personal-use exception, where an unverified app is used by its owner or a few people the owner knows.

`drive.file` is **non-sensitive**. It gives per-file access: files the app creates, plus files the user opens with the app or shares with it through the Google Picker. Google recommends it for most Drive apps and says it allows a more streamlined verification. The price is that the app sees only the files the user picked. A "sync this whole folder and everything added later" feature does not fit that scope.

A service account is not a user grant. Users would share a folder with the service account's email address, and no per-user consent screen appears. Google exempts a service account that touches only its own data from verification. Whether that exemption covers files that users share with it is not stated on the pages read.

## Why it matters for this project

P6.6 pass 2 decided Personal mode, which is correct for one operator and wrong for a SaaS. The owner now wants many users and many accounts. The access path decides whether Orbit needs a paid annual audit, whether a folder can be synced, and whether Orbit must host a file picker. This note gives the facts. The recommendation is in P6.9 and the choice is the owner's gate.

## How it works

Take the same product with three paths. Under `drive.readonly`, a user clicks Connect, sees a consent screen that names the whole Drive, and Orbit can list and watch one folder and its children, as P6.2 and P6.3 designed. Google requires the verified-app and CASA path before more than the personal-use handful of users can do this. Under `drive.file`, the user clicks Connect, then a Picker window opens inside a page, and the user chooses files. Orbit can read those files and nothing else. Under a service account, the user opens Drive, shares a folder with an address like the service account's email, and pastes the folder id into the host application. No Google consent appears, and the service account reads whatever is shared with it.

## Key findings and evidence

- **Restricted list for Drive.** `drive`, `drive.readonly`, `drive.activity`, `drive.activity.readonly`, `drive.meet.readonly`, `drive.metadata`, `drive.metadata.readonly` and `drive.scripts` are restricted. `drive.file`, `drive.appdata`, `drive.appfolder` and `drive.install` are non-sensitive. (Drive API-specific auth page.) Note that `drive.metadata.readonly` is also restricted, so a metadata-only change feed does not escape the review.
- **Security assessment.** "If you store restricted scope data on servers (or transmit), then you must go through a security assessment." The assessment is by an independent, Google-approved assessor, uses the CASA framework, repeats at least every 12 months from the assessor's Letter of Assessment date, and "can potentially take several weeks". Brand verification comes first and "typically takes 2-3 business days". (Restricted scope verification page.) The fee is not stated on the pages read.
- **Permitted application types.** Drive restricted scopes are limited to backup and sync, productivity and education, and reporting and security apps. (Drive API-specific auth page.) Which type Orbit would claim is not decided.
- **Verification inputs.** A public home page, a privacy policy on the same domain that meets the Limited Use rules, ownership of authorized domains, and accurate consent-screen branding. (Restricted scope verification page.)
- **Exceptions.** Personal use ("the only user of your app or ... only a few users, all of whom are known personally to you"), development and testing projects, service-owned data only, internal use inside a Workspace organization, and domain-wide installation. A user cap applies to an unverified app; the cap number is not on that page. (Restricted scope verification page.) An External app in Testing gets refresh tokens that expire in 7 days. (OAuth 2.0 overview.)
- **`drive.file` and the Picker.** `drive.file` covers files "that you open with an app or that the user shares with an app while using the Google Picker API or the app's file picker". Google recommends migrating from restricted scopes to it and says it works with all Drive REST resources. The Picker has a flexible mode and a strict mode; strict mode permits only `drive.file`. (Drive API-specific auth page; Picker overview.)
- **Web server flow.** A web application obtains tokens through a redirect, sends a `state` value that the redirect must return, requests `access_type=offline` to receive a refresh token on the first code exchange, may send `prompt=consent`, and may offer granular consent, so the user may grant fewer scopes than requested. The page read does not describe PKCE for web clients; the desktop page does. (Web server OAuth page.)
- **Refresh token death.** Documented causes: the user revoked access, six months unused, a password change when Gmail scopes are in the token, too many live tokens (100 per Google Account per OAuth client), time-based access ending, an admin restricting the service, and a 7-day expiry for External apps in Testing. (OAuth 2.0 overview.)
- **Revocation events.** Cross-Account Protection (RISC) sends signed security events to a registered receiver. Relevant events: `token-revoked` (identifies a refresh token by prefix or by a double SHA-512 hash; "if you store the corresponding refresh token, delete it and request the user to re-consent"), `tokens-revoked`, `account-disabled`, `account-enabled`, `sessions-revoked`. Events can be duplicated (de-duplicate by `jti`) and "if your receiver is down for an extended period of time you may permanently miss some events". Setup needs the RISC API enabled in the project, a service account with the RISC Configuration Admin role, acceptance of the RISC terms, and a registered receiver. (Cross-Account Protection page.)

## Limits and unknowns

Everything above is from Google's pages. Nothing was submitted for verification and no consent flow was run. Open facts, carried into P6.8 and P6.9 as blockers: whether Google's web client accepts PKCE; whether `prompt=consent` is needed to get a refresh token again on reconnect; whether a folder picked with `drive.file` exposes its children or later files; whether a consumer Google Account can share a folder with a service account and whether the service-owned-data exemption covers shared user files; which application type Orbit would claim; the assessor's fee and queue time; and whether RISC works for a project in a given audience.

## Research recommendation

**Recommendation:** adapt. For a public multi-user Orbit, use `drive.file` with the Picker as the first path, keep `drive.readonly` only for the owner's own project in Personal mode, and treat `drive.readonly` plus CASA as a later upgrade if customers need whole-folder sync. Use a service account only where one tenant owns the service account.
**Considered:** `drive.readonly` for everyone (best fit with P6.2 and P6.3, but needs verification, an annual assessment, an eligible application type and a public home page and privacy policy before launch); a service account for everyone (no consent screen, but one shared identity reads every folder shared with it, so one tenant can name another tenant's folder id).
**Why / consequences:** the recommended path avoids the assessment and the review queue but changes the Drive source from "walk a folder" to "read the files the user picked", and it needs a browser page that hosts the Picker.
**Do not copy:** the idea that Personal mode (owner only) scales. Its user cap and unverified-app screen make it a single-operator mode.

## Technical references

### Source documentation

- https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/picker/guides/overview, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/oauth2/web-server, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/oauth2, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/risc, retrieved 2026-12-01.
- https://appdefensealliance.dev/casa (the CASA framework home; the page read gave navigation only, no fee or timeline), retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Restricted scope verification, "Security assessment" | When the annual assessment applies |
| Drive API-specific auth, scope tables and "Qualifications for restricted scopes" | Which scopes are restricted and which application types may use them |
| Cross-Account Protection, "Supported event types" | What Orbit must do on a revocation event |

### See also

- [OAUTH_CONSENT_AND_TOKEN_REFRESH.md](OAUTH_CONSENT_AND_TOKEN_REFRESH.md), the pass 1 note on the desktop flow.
- [DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md](DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md), the service-account facts.
- [CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md](CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md).
