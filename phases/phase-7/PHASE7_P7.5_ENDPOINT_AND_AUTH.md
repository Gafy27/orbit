# P7.5 Endpoint, path templating, and authentication

**Status:** **DRAFT** (2026-12-01)
**Kind:** Decision
**Depends on:** P7.4 (HTTP connector); P6.6 (token provider: Get, Recover, Check, Auth); RFC 6749 section 4.4 (client credentials, retrieved 2026-12-01); RFC 7617 (HTTP Basic)
**Feeds:** P7.6, P7.7; listed amendment to P6.6
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

The HTTP sink connector must name a URL, a method, headers, and a way to authenticate, without putting secrets in the job file and without inventing a second token system next to the core token provider (P6.6, as re-homed in P7.1).

## Problem or Decision

How is the endpoint configured? How are path and header placeholders filled from a record? Which authentication kinds are in scope, and how do they use environment variables or the P6.6 token provider?

## Constraints (locked unless reopened)

- L1. Secrets never appear in config (P7.1 L2). The job file may name an environment variable or a P6.6 credential, never a token, password, or client secret.
- L2. There is no embedded scripting language in the destination (the field-mapping rule is in P7.6; path and header placeholders follow the same spirit).
- L3. HTTPS is required, except for a loopback host.
- L4. Design is prose and tables only.

## Decision and design

**D1. The destination names a URL, a method, static headers, and optional path placeholders.**

The operator configures:

- A URL, including scheme and host. HTTPS is required. `http` is allowed only when the host is loopback (localhost or a loopback address). Any other cleartext URL is a configuration error at Check, exit 2.
- A method, from a fixed list: POST, PUT, PATCH. POST is the default when the method is omitted. GET, HEAD and DELETE are not write methods for this destination. OPTIONS and others are not offered.
- Static headers, as name and value pairs. Header names are case-insensitive as in HTTP. A header value may be a literal, or a reference to an environment variable when the value is a secret (D3). Literals must not be used for tokens or passwords.
- An optional health URL, used only by Check and Describe (P7.4 D3 and D5).

Path templating uses a named placeholder of the form of a field name in braces, for example a segment that stands for the record's id field. Placeholders are allowed only in one-request-per-record mode (P7.6). In a batch request the URL is constant for the batch, because a single URL cannot honestly take a different path value from each record. A placeholder that is not a mapped field name, or that is empty after mapping, is a configuration or record error: the request is not sent, and the record is classified under the skip or stop policy in P7.7.

The same placeholders may appear in non-secret header values, only in one-request-per-record mode. Secret headers are never templated.

The destination does not follow a 3xx redirect on Write. A redirect would deliver the body to a host the job file did not name. Check may report a health-URL redirect as a failure.

**D2. Authentication is one of five kinds. OAuth kinds use the P6.6 token provider.**

| Kind | What Orbit sends | Secret references in config | Token lifetime |
|------|------------------|-----------------------------|----------------|
| none | No authentication header | none | n/a |
| bearer | An Authorization header with a Bearer token | one environment variable for the token | static; a 401 is a permanent credential failure, not a refresh |
| api_key | A named header (the operator chooses the name; there is no single default beyond what the operator sets) whose value is the key | one environment variable for the key | static; a 401 is a permanent credential failure |
| basic | An Authorization header with HTTP Basic, as in RFC 7617, from a user and a password | two environment variables, one for the user and one for the password | static; a 401 is a permanent credential failure |
| oauth | An Authorization header with a Bearer access token obtained from the P6.6 token provider | a credential name already understood by P6.6; client secrets stay in environment variables or the encrypted store as P6.6 specifies | Get before the write; Recover once on 401, then retry the write once; no second recovery for the same write |

The oauth kind covers two grants, selected on the credential:

- Refresh, as already designed in P6.6 for a person who has consented (or for a stored refresh token). Auth remains the P6.6 Auth command. This is the path when the API authorises a person.
- Client credentials, as in RFC 6749 section 4.4. The config names a token URL, optional scope, a client-id environment variable and a client-secret environment variable. Orbit posts to the token endpoint with grant type client credentials, authenticating the client as the RFC example does (HTTP Basic over TLS). A refresh token should not be issued (RFC 6749 section 4.4.3) and is not stored. When the access token is near expiry, or when Recover runs, Orbit repeats the same token request. There is no Auth command for this grant, because there is no person to consent.

P6.6's published text does not yet name a client-credentials adapter. This phase lists an amendment and does not edit that text. Until the amendment is accepted, client credentials are designed here as a P6.6 adapter that implements Get, Recover and Check, and that has no Auth.

Get, Recover, expiry skew, and "one refresh (or token request) at a time per credential" are reused from P6.6, not redesigned. A client-credentials credential still has a process-wide lock for that credential name so two jobs do not stampede the token endpoint.

**D3. Secrets are resolved at runtime and never logged.**

Check confirms that every named environment variable is set, and that a named P6.6 credential exists and passes Check. Log lines and dry-run output may print header names, the chosen auth kind, and the credential name. They must not print token values, passwords, client secrets, or the resolved Authorization header. A job file that contains a literal token, password or client secret is a configuration error at Check, exit 2, when a recognisable secret field is used that way. Operators can still put a secret in a generic literal header; Check cannot catch every case, and the rule remains that they must not.

**D4. Host and port are taken only from the configured URL, not from a record field.**

A placeholder may fill a path segment or a query value, not the scheme, host or port. This keeps a record from redirecting the write to a different origin.

## Consequences

- Any REST API that accepts HTTPS (or loopback) and one of the listed methods can be named as a destination.
- Machine-to-machine APIs use client credentials through P6.6; person-authorised APIs use the existing refresh path.
- Static bearer and API-key jobs stay simple, at the cost of no automatic renewal (the operator rotates the environment variable).
- A listed amendment to P6.6 is required for the client-credentials adapter.

## Alternatives considered

- A custom token fetch only inside the HTTP sink. Rejected: it would duplicate P6.6's expiry, lock and Recover behaviour.
- Offering the resource-owner password grant. Rejected: it puts a user's password in the client; RFC 6749 includes it, Phase 7 does not.
- Allowing path placeholders in batch mode, filled from the first record. Rejected: silent and wrong when records do not share a path value.
- Following Write redirects. Rejected: the body could land on a host the job did not name.

## Notes and residual risks

- Some authorization servers accept client id and secret in the form body rather than the Basic header. The RFC example uses Basic. Other styles are a later adapter if an operator needs them.
- A static bearer token that expires will fail with 401 and stop or skip as P7.7 specifies; it will not refresh.
