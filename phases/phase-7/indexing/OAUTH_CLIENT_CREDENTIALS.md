# Obtaining an access token with only client credentials

**Kind:** module
**Source:** RFC 6749 (The OAuth 2.0 Authorization Framework), section 4.4, Client Credentials Grant, https://www.rfc-editor.org/rfc/rfc6749, retrieved 2026-12-01. No live token request was made.
**Concerns:** Phase 7 objective: an unattended HTTP destination that can authenticate to an API as itself, not as a person
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How does a confidential client obtain an access token without a person?

## Answer in plain language

The client credentials grant lets a confidential client ask the token endpoint for an access token using only its own client id and secret. There is no consent step and no user. The token endpoint authenticates the client and, if valid, issues an access token. A refresh token should not be included in that response; when the access token expires, the client repeats the same request. [S]

## Why it matters for this project

P6.6 already designs user consent and refresh tokens for Drive. Many machine-to-machine APIs have no user to consent. This grant is the unattended path for those. The Get and Recover duties in P6.6 still fit: obtain a valid access token, and recover once after a 401. There is no Auth command, because there is no person. [I]

## How it works

Take a job that posts records to a vendor API. The config names a token URL, a client id variable and a client secret variable. Orbit authenticates to the token endpoint, typically with an HTTP Basic pair of id and secret, and sends a form body whose grant type is client credentials, with an optional scope. It stores the access token and its expiry in memory, uses it as a bearer token on the API, and repeats the token request when the token is near expiry or when the API answers 401. [S][I]

## Key findings and evidence

- The client can request an access token using only its client credentials when it is requesting access to resources under its control, or those of another owner previously arranged with the authorization server. (RFC 6749, section 4.4.) [S]
- The client credentials grant type must only be used by confidential clients. (RFC 6749, section 4.4.) [S]
- No additional authorization request is needed. The client posts to the token endpoint with grant type `client_credentials` and optional scope, and must authenticate as described in section 3.2.1. The example authenticates with HTTP Basic and a form body, over TLS. (RFC 6749, section 4.4.2.) [S]
- If valid, the authorization server issues an access token as in section 5.1. A refresh token should not be included. (RFC 6749, section 4.4.3.) [S]

## Limits and unknowns

Inspected: RFC 6749 section 4.4, retrieved 2026-12-01. Not executed. Some authorization servers accept the client id and secret in the form body instead of the Basic header; the RFC's example uses Basic. Phase 7 should follow the RFC example and treat other styles as a later extension if an operator needs them (not a blocker for the design, a possible later adapter).

## Research recommendation

**Recommendation:** adopt. Support this grant as an auth kind on the HTTP destination, reusing the P6.6 Get and Recover duties, with the client id and secret named only by environment variables, and with no refresh token stored.
**Considered:** sending the operator through `orbit auth` for these APIs, which has no user to consent; putting a custom token fetch only in the HTTP sink, which would duplicate P6.6's expiry, lock and Recover behaviour.
**Why / consequences:** unattended jobs can authenticate as themselves. The cost is a listed amendment to P6.6, whose text is not edited in this phase, to admit a client-credentials adapter that has no Auth command.
**Do not copy:** the resource-owner password grant, which RFC 6749 includes but which puts a user's password in the client; Phase 7 does not offer it.

## Technical references

### Source documentation

- RFC 6749, section 4.4, https://www.rfc-editor.org/rfc/rfc6749, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| RFC 6749 section 4.4 | The grant, the token request, and that a refresh token should not be issued |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| RFC 6749 sections 5.1 and 3.2.1 | The access-token response fields and how the client authenticates |
