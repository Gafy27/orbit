# Which Google credential an unattended job can hold

**Kind:** module
**Source:** official Google pages retrieved 2026-12-01: https://developers.google.com/identity/protocols/oauth2, https://developers.google.com/workspace/guides/create-credentials, https://developers.google.com/workspace/drive/api/guides/api-specific-auth, https://developers.google.com/workspace/drive/api/guides/handle-errors; no local pin, no live call
**Concerns:** Phase 6 objective: a Drive source that keeps working in `orbit serve` without a person at the keyboard; carries the earlier token-refresh question (P5.3 Q7)
**Verdict axis:** dependency-candidate
**Status:** draft. Pass 1 recommended a service account for unattended jobs. Pass 2 (2026-12-01, t448u/t449u) keeps that path as an alternative and designs user OAuth with automatic renewal in [OAUTH_CONSENT_AND_TOKEN_REFRESH.md](OAUTH_CONSENT_AND_TOKEN_REFRESH.md) and P6.6.

**Question:** Which credential can a long-running, unattended job hold?

## Answer in plain language

A service account is an identity that belongs to the application. It signs its own short-lived tokens from a private key, needs no consent screen, and has no refresh token to expire. It reaches only what has been shared with it. A user's OAuth credential acts as a person, needs a one-time consent, and relies on a refresh token that Google can stop honouring: the user revokes it, six months pass unused, the app is in Testing status (seven days), or an administrator's session policy ends it. For a job that runs for months unattended, the service account is the fit. [S]

## Why it matters for this project

Orbit's rule is that secrets live only in the environment or a file the environment points to (P1.1 D3). A service-account key fits that rule as a static secret. A refresh token also fits the rule as a secret, but it changes over time and can die, which is the question left open in P5.3 Q7. [I]

## How it works

Take a service account named by an email address. A person shares one Drive folder with that address as a viewer. Orbit loads the account's key from the file or variable the config names, signs a token request, receives an access token valid for a short time, and uses it for Drive calls. Before the token ends, Orbit signs another request. No person is involved, and the key does not expire by itself. If the folder is not shared, Drive answers not found, and the job fails with a clear message at `orbit check`. [S][I]

## Key findings and evidence

- For server-to-server interactions Google directs applications to service accounts; no OAuth client id is required. (OAuth overview.) [S]
- A service account has its own generated email address, a client id, and at least one key pair; the key signs a request for an access token. (OAuth overview.) [S]
- A service account can reach all resources it has permission to access, including specific shared documents. Domain-wide delegation lets it act for users and needs a Workspace super administrator. (create-credentials page.) [S]
- A file or folder not shared with the caller is answered as not found; for shared drives the request must set the shared-drive flag. (errors page.) [S]
- Service accounts have no storage quota and cannot own files; this affects writing, not reading. (errors page.) [S]
- A refresh token can stop working if the user revokes access, if it is unused for six months, if the user exceeds a maximum number of live tokens, if time-limited access ends, or if an administrator's session control applies. (OAuth overview.) [S]
- For an external consent screen in Testing status, the refresh token expires in 7 days. (OAuth overview.) [S]
- There is a limit of 100 refresh tokens per Google Account per client id, and the oldest is invalidated without warning past it. The limit does not apply to service accounts. (OAuth overview.) [S]
- Deploying user credentials on a server for long-running jobs is discouraged, because session control can end them with no way to re-authenticate. (OAuth overview.) [S]
- Scopes: `drive.readonly` lets an app view and download all files and is listed as restricted. `drive.metadata.readonly` shows metadata only. `drive.file` covers files the app created or the user opened with it, which suits a picker, not a folder sync. Restricted scopes need verification for applications offered to users. (scopes page.) [S]

## Limits and unknowns

Inspected: the pages above. Not executed: no key was created and no token was requested. The pages do not say whether the restricted-scope verification applies to a private application that uses a service account for its own data (blocker B-1). Sharing a folder with a service account is the documented mechanism for access to specific resources, but the Drive pages read here do not give the exact sharing steps.

## Research recommendation

**Recommendation:** adopt a service account with the `drive.readonly` scope for v1, and leave OAuth refresh unbuilt (open question Q2).
**Considered:** an OAuth refresh token in the environment, which can expire silently and needs a consent step; domain-wide delegation, which needs an administrator and is more access than a folder sync needs.
**Why / consequences:** no refresh state to store, no consent flow, and a key that is a plain secret. The cost is that someone must share each folder with the service account's address.
**Do not copy:** the samples that rely on application default credentials from the machine; a long-running job should name its credential explicitly.

## Technical references

### Source documentation

- https://developers.google.com/identity/protocols/oauth2, retrieved 2026-12-01.
- https://developers.google.com/workspace/guides/create-credentials, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| OAuth overview, refresh token expiration | Why a user refresh token is a poor unattended credential |
| create-credentials page, service account row | What a service account can reach |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| scopes page | Choosing the narrowest scope that can download |

### See also

- [DRIVE_QUOTAS_AND_ERRORS.md](DRIVE_QUOTAS_AND_ERRORS.md), for the error each missing permission produces.
