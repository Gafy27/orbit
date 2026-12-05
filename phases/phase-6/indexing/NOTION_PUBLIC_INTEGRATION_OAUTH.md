# Notion public integration OAuth, as a connected-account provider

**Kind:** module
**Source:** Notion developer documentation: Authorization, Create a token, Refresh a token, Revoke a token, and Webhooks, retrieved 2026-12-01 (URLs under Technical references); nothing was run against Notion
**Concerns:** Phase 6 objective: Notion is the second OAuth provider behind the connected-account seam (P6.6 D9)
**Verdict axis:** proposal
**Status:** draft

**Question:** What does a Notion public integration give Orbit for authorization, token refresh, revocation and change events, and how does it differ from the Google flow?

## Answer in plain language

A Notion OAuth integration lets each user authorize it for their own workspace. There is no test-user list and no security assessment on the pages read, and Notion says authorization can start as soon as the client credentials and redirect URI are set; Marketplace review is not required. The user is sent to Notion's authorization URL with the client id, the redirect URI, `response_type=code`, `owner=user`, and an optional `state`. Notion shows a page where the user chooses which pages to share. Notion redirects to the redirect URI with a `code` and the `state`, or with an `error`. The server exchanges the code at `https://api.notion.com/v1/oauth/token`, using HTTP Basic authentication with the client id and secret.

The token response holds an `access_token` and a `refresh_token`, and also identifies the bot, the workspace and the owner. Refreshing sends the refresh token to the same endpoint and returns **a new access token and a new refresh token**. This matters for Orbit: the refresh token is replaced on every refresh, so the new one must be stored before the old one is used again. Notion also has endpoints to introspect and to revoke a token.

Notion webhooks report content events (pages, databases, data sources, comments, views, file uploads). The event list read has no event for "the integration was removed" or "access was revoked". Orbit therefore learns that a Notion grant died when a refresh or a call fails.

## Why it matters for this project

The owner asked for Notion public-integration OAuth beside Google. Notion's refresh-token rotation is the harder requirement: two processes that refresh the same account at once could each present the same refresh token, and the second would fail. The single-flight rule in P6.6 D6 and the version check in P6.7 D8 exist for this case. Notion has no revocation event, so the daily check in P6.6 D5 is the detection path.

## How it works

One example. A user clicks Connect Notion on the host application. Orbit sends them to Notion's authorization URL, with `owner=user` and a fresh `state`. The user picks pages and allows access. Notion redirects back with `code` and `state`. Orbit checks the `state`, posts the code to the token endpoint with the Basic header, and stores the access token, the refresh token, the bot id and the workspace id and name. A day later, Orbit's check refreshes the account: it posts the stored refresh token, receives a new pair, and writes the pair to the vault in one step. If the post fails after Notion has issued the new pair, the new refresh token exists only in memory; Orbit must retry the write before it releases the single-flight lock.

## Key findings and evidence

- Authorization URL parameters: client id, redirect URI, response type `code`, `owner` (user), and `state`, which "can also be used to prevent CSRF attacks". PKCE is not described on the pages read. (Authorization guide.)
- The redirect carries `code` and `state`; a denial redirects with an `error` query parameter. (Authorization guide.)
- The token exchange uses HTTP Basic authentication built from the client id and secret and a JSON body with `grant_type` `authorization_code`, the `code` and the `redirect_uri`. (Authorization guide; Create a token.)
- The response includes `access_token`, `refresh_token`, `bot_id`, `workspace_id`, `workspace_name` and `owner`. (Authorization guide.)
- Refresh: "Refreshing an access token will generate a new access token and a new refresh token." The body is `grant_type` `refresh_token` and the refresh token, with the same Basic header. (Authorization guide, step 6; Refresh a token.)
- Revoke and introspect endpoints exist under the token endpoints. (API reference navigation; Revoke a token.)
- After a user authorizes, "only that user is able to interact or share pages and databases with the connection"; each person who wants to use it must authorize. (Authorization guide.) So one Notion account per user and workspace, not one per organization.
- Webhooks: each request carries `X-Notion-Signature`, an HMAC-SHA256 of the body keyed by a `verification_token` that Notion sends in a one-time request; event types are pages, databases, data sources, comments, views and file uploads; public-integration events carry `accessible_by`. No revocation event is listed. (Webhooks pages.)

## Limits and unknowns

Not found on the pages read: how long a Notion access token lives, how long a refresh token lives, the error body when a refresh token is refused, and whether the token endpoint accepts PKCE. The create-a-token and refresh pages were fetched, but only the request shape in the authorization guide was read closely; their response schemas were not read in full. The webhook list was read, not the delivery guarantees. No call was made.

## Research recommendation

**Recommendation:** adopt as a second provider adapter. Use `state` always; send PKCE only if the adapter proves Notion accepts it; persist the new refresh token before using the new access token; detect death by a failed refresh or a failed call and by a daily check; do not build on webhooks for revocation.
**Considered:** subscribing to Notion webhooks to learn of revocation (the event list has none); keeping Notion on a static internal token (that remains right for a single workspace, per P6.6 D8).
**Why / consequences:** a Notion account is cheap to support once the vault does compare-and-set saves and single-flight refresh. The cost is that a lost write after rotation kills the grant until the user reconnects.
**Do not copy:** the Google assumption that a refresh token stays the same across refreshes.

## Technical references

### Source documentation

- https://developers.notion.com/docs/authorization, retrieved 2026-12-01.
- https://developers.notion.com/reference/create-a-token, retrieved 2026-12-01.
- https://developers.notion.com/reference/refresh-a-token, retrieved 2026-12-01.
- https://developers.notion.com/reference/revoke-token, retrieved 2026-12-01.
- https://developers.notion.com/reference/webhooks and https://developers.notion.com/reference/webhooks-events-delivery, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Authorization guide, steps 1 to 6 | The whole flow and the rotating refresh token |
| Webhooks event list | That no revocation event exists |

### See also

- [CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md](CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md).
- [../../phase-4/indexing/NOTION_API_READING.md](../../phase-4/indexing/NOTION_API_READING.md), the Phase 4 note on the Notion API.
