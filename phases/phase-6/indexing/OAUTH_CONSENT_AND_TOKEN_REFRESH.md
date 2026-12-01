# Consent flow, scopes, refresh tokens and token death

**Kind:** module
**Source:** official Google pages retrieved 2026-12-01: https://developers.google.com/identity/protocols/oauth2, https://developers.google.com/identity/protocols/oauth2/native-app, https://developers.google.com/identity/protocols/oauth2/limited-input-device, https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration, https://developers.google.com/workspace/drive/api/guides/api-specific-auth, https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification, https://support.google.com/cloud/answer/13464323, https://support.google.com/cloud/answer/15549945; no local pin, no live call, no credential was used
**Concerns:** Phase 6 objective: an unattended Drive job that uses a person's OAuth grant and renews access tokens by itself; a seam Phase 4 OAuth APIs can reuse
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** Which one-time consent flow can a headless Orbit host use for the Drive scopes a folder sync needs, how should tokens be kept and renewed, and what happens when a refresh token dies?

## Answer in plain language

The consent flow that can request `drive.readonly` is the desktop loopback redirect, not the device flow. Google's device-flow page lists only two Drive scopes as allowed, `drive.appdata` and `drive.file`, and `drive.readonly` is not among them. `drive.file` covers only files the app created or the user opened with a picker, which is not enough to walk a folder the user already has. The loopback flow is the desktop-app flow Google still supports: Orbit listens on 127.0.0.1, a browser on that machine (or a forwarded port) completes consent, and Orbit receives a refresh token. Access tokens are short-lived and can be refreshed without the user, until the refresh token itself dies. [S]

## Why it matters for this project

Gabriel asked for OAuth with automatic renewal (chat t448u, t449u). A headless `orbit serve` host has no browser, so the consent command and the long-running process must be able to live on different machines that share a token store. The same store and refresh rules should not be tied to Drive, because Notion public integrations and other OAuth APIs will need them (P5.3 Q7). [I]

## How it works

Take an operator at a laptop, with the Orbit state directory also used by a headless server. They run `orbit auth drive`. Orbit binds a local listener, opens a browser to Google's authorization page, the operator consents, Google redirects to the loopback address, and Orbit exchanges the code for an access token and a refresh token and writes them, encrypted, into the state directory. Later, `orbit serve` on the server reads that store, refreshes the access token before it expires, and retries a Drive call once if Google answers 401. If a refresh is refused because the grant is dead, the Drive job fails with class `auth` and the status path tells the operator to run `orbit auth drive` again. [I]

## Key findings and evidence

### Loopback redirect (desktop apps)

- Desktop applications include CLI tools and background sync utilities. They open a system browser and supply a local redirect URI, typically a loopback IP address. (native-app guide.) [S]
- Create a client of type Desktop app. Desktop apps are public clients and cannot keep secrets confidential. Always use PKCE when requesting authorization codes. S256 is the recommended challenge method. (native-app guide.) [S]
- The loopback redirect URI has the form `http://127.0.0.1:port` or `http://[::1]:port`. The app queries the platform for a loopback address and starts a listener on a random available port. `localhost` may be used in place of the loopback IP but can conflict with firewalls. (native-app guide, redirect_uri table and loopback section.) [S]
- The loopback flow is deprecated for Android, Chrome and iOS clients, and continues to be supported for desktop apps. (loopback migration guide, last updated 2026-11-19.) [S]
- The out-of-band, manual copy-and-paste redirect is no longer supported. (native-app guide.) [S]
- Incremental authorization is not supported for installed apps, because the client cannot keep a client secret confidential. (native-app guide.) [S]
- A successful code exchange returns a short-lived access token, an `expires_in` lifetime in seconds (the published example is 3920), a refresh token, and, when the user granted time-based access, a `refresh_token_expires_in`. Applications should store both tokens in a secure, long-lived location usable across invocations. (native-app guide.) [S]
- Access tokens can be refreshed without prompting the user, including when the user is not present, if offline access to the scopes was requested. The refresh call is a POST to `https://oauth2.googleapis.com/token` with grant type `refresh_token`. (native-app guide.) [S]
- On `invalid_grant` while refreshing, the token may have expired or been invalidated; the application must authenticate the user again. (native-app guide.) [S]
- There is a limit of 100 refresh tokens per Google Account per OAuth client, and a larger per-user limit across clients; the oldest is invalidated without warning past it. Save tokens and keep using them. The 100-token limit does not apply to service accounts. (OAuth overview.) [S]

### Device flow

- The device flow is for devices that have no browser or have limited input. The device shows a user code and a URL; the user authorizes on another device; the first device polls for tokens. (limited-input-device guide.) [S]
- The page states, in a prominent note, that this flow supports a limited set of scopes, and later: the OAuth 2.0 flow for devices is supported only for the listed scopes. For Drive, the list is `drive.appdata` and `drive.file` only. OpenID Connect and two YouTube scopes are also listed. `drive.readonly` is not listed. (limited-input-device guide, Allowed scopes, retrieved 2026-12-01, page last updated 2026-11-19.) [S]
- Incremental authorization is not supported for devices. (same page.) [S]

### Scopes and verification

- `drive.file` is a non-sensitive scope: create or modify files the app opened, or that the user shared with the app while using the Google Picker or the app's file picker. (Drive scopes page.) [S]
- `drive.readonly` is a restricted scope: view and download all of the user's Drive files. Restricted scopes require restricted-scope OAuth verification for apps that do not qualify for an exception. If an app stores or transmits restricted-scope data on servers, a security assessment is required as part of that verification. (Drive scopes page; restricted-scope verification page.) [S]
- `drive.metadata.readonly` is also restricted and does not authorize downloading content. (Drive scopes page; manage-downloads guide, earlier note.) [S]
- Apps that qualify as backup and sync, or as productivity tools that interact with Drive files, are among the types permitted to use restricted Drive scopes. (Drive scopes page, qualifications.) [S]
- Verification is not mandatory for: Personal mode apps (only the creator's Google Account, no unverified-app warning, a one-time choice); Internal use apps (Google Workspace or Cloud Identity organization, project owned by the organization); development, testing or staging (but the unverified screen and a 100-user cap apply); limited audiences under 100 users (with the unverified screen); and service-account access to the app's own data. (Help Center, "When is verification not needed".) [S]
- Personal mode is not subject to the OAuth user cap or the 7-day test-user token expiration. (Manage App Audience help page, cited in search of the official Help Center.) The 7-day expiry itself is also stated in the OAuth overview for an External consent screen in Testing status, unless the only scopes are name, email and profile. [S]
- Publishing status Testing, for External apps, limits authorizations to listed test users, shows a warning, and expires those authorizations in seven days, including the refresh token when offline access was requested. Publishing status is not applicable to Internal or Personal projects. (Manage App Audience help page.) [S]

### Refresh token death

A granted refresh token might stop working for any of these documented reasons (OAuth overview, Refresh token expiration): [S]

- The user has revoked the app's access.
- The refresh token has not been used for six months.
- The user changed passwords and the refresh token contains Gmail scopes.
- The user account has exceeded a maximum number of granted live refresh tokens.
- The user granted time-based access and that access expired.
- For an External consent screen in Testing status, the refresh token expires in seven days (with the profile-only exception above).
- A Google Cloud session-control policy can end a grant with `invalid_grant` for applications that use the Cloud Platform scope; the overview also discourages deploying user credentials on a server for long-running jobs when such a policy may apply.

A password change is listed only together with Gmail scopes. A Drive-only grant is not stated to die on a password change. Any refresh that fails with `invalid_grant` is treated the same way, whatever the cause. [S][I]

## Limits and unknowns

Inspected: the pages above, retrieved 2026-12-01. Not executed: no consent, no token request, no Drive call. Open:

- Whether a newly created Desktop-app client already authorizes every loopback URI of the documented form, or the operator must add the URI (including port) on the client. The native-app page says the redirect URI must match an authorized URI or the server returns `redirect_uri_mismatch`. (blocker B-9)
- Whether the desktop authorization request must include an `access_type` of `offline` to receive a refresh token. The installed-app parameter table does not list `access_type`, and the code-exchange section says a refresh token is returned. The refresh section speaks of "if you requested offline access". (blocker B-10)
- Whether a security assessment still applies to a Personal or Internal app that stores Drive content on a server (Rift). The assessment is described as part of restricted-scope verification, and those app types are exempt from verification. (noted under B-1, narrowed)

## Research recommendation

**Recommendation:** adopt the desktop loopback flow for `orbit auth drive`, with PKCE (S256), a Desktop-app client, and the `drive.readonly` scope. Do not use the device flow for Drive folder sync. Refresh access tokens before `expires_in` elapses, and once more after a 401; treat a failed refresh as a dead grant.
**Considered:** the device flow, which would be convenient on a headless host but cannot request `drive.readonly`; `drive.file` alone, which cannot walk an existing folder without a picker; leaving tokens static, which Gabriel rejected.
**Why / consequences:** the loopback flow is the one Google still supports for CLI tools and the one that can obtain the scope a folder sync needs. The cost is that the one-time consent needs a browser on some machine, and the encrypted store (and its key) must reach the headless host.
**Do not copy:** the deprecated out-of-band redirect; device-flow samples that request scopes outside the allowed list.

## Technical references

### Source documentation

- https://developers.google.com/identity/protocols/oauth2, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/oauth2/native-app, retrieved 2026-12-01 (page last updated 2026-11-19).
- https://developers.google.com/identity/protocols/oauth2/limited-input-device, retrieved 2026-12-01 (page last updated 2026-11-19).
- https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth, retrieved 2026-12-01.
- https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification, retrieved 2026-12-01.
- https://support.google.com/cloud/answer/13464323, retrieved 2026-12-01.
- https://support.google.com/cloud/answer/15549945 (Manage App Audience), retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| limited-input-device guide, Allowed scopes | That `drive.readonly` is not allowed on the device flow |
| native-app guide, loopback section and token refresh | The consent and renew path |
| OAuth overview, refresh token expiration | Why a grant can die |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| Drive scopes page and verification exemptions | Choosing Personal, Internal or a verified External app |
| loopback migration guide | Confirming desktop still supports loopback |

### See also

- [DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md](DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md), for the service-account alternative, which this phase keeps.
