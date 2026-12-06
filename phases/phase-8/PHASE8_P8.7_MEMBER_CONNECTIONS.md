# P8.7 External connection providers (generic seam, WorkOS Pipes first)

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.1, P8.4, P8.5, P6.6, P6.7. Amends P8.5 D2 and P8.4 D6 by listing: an integration may be brokered, in which case Orbit does not run the OAuth flow.

## Design explained

Until now Orbit mounts OAuth itself: PKCE, state, callback, token exchange, refresh, vault (P6.6 to P6.8, P8.5). That means Orbit owns each provider's OAuth client, consent screen, app verification (P6.9) and refresh logic. This subphase adds a second way to get a credential: a **connection provider** (an IdP-side broker) owns the whole OAuth connection, and Orbit only asks it for a fresh access token when a worker needs one. First implementation: **WorkOS Pipes**. The seam is generic so Nango, Pipedream or Auth0 token vault can follow.

Two kinds of integration then exist:

| `mode` | Who runs consent | Who stores and refreshes tokens | Orbit keeps |
|---|---|---|---|
| `native` (today) | Orbit hosted page (P8.5) | Orbit vault (P6.7) | encrypted grant |
| `brokered` (new) | the broker's widget or hosted flow | the broker | no token, only a reference |

```text
end user ─► host app (Cosmos) ─► broker widget (WorkOS Pipes) ─► provider consent
                    │                      │
                    │ webhook / poll        └── stores + refreshes the grant
                    ▼
        Orbit  POST /v1/accounts/link {owner, integration, external_ref}
                    │
 worker ── TokenProvider(account) ──► broker API: "access token for (user, provider)" ──► connector
```

## Decisions

### D1 — A `ConnectionProvider` seam beside the vault

```ts
interface ConnectionProvider {
  readonly kind: string;                                   // "workos"
  getAccessToken(ref: ExternalRef): Promise<TokenResult>;  // fresh token, broker refreshes
  status(ref: ExternalRef): Promise<LinkStatus>;           // connected | needs_reauth | not_installed
  verifyEvent(headers, rawBody): ProviderEvent;            // signature check for its webhooks
  revoke?(ref: ExternalRef): Promise<void>;
}
type TokenResult = { ok: true; token: string; expiresAt?: Date; scopes?: string[] }
                 | { ok: false; reason: "needs_reauth" | "not_installed" | "provider_error"; retryable: boolean };
```

It plugs into the P6.6 token provider: for an account whose `credential_source` is `broker`, the token provider calls `getAccessToken` instead of reading and refreshing the vault. The connector sees the same `Bearer` token as before; connectors do not change.

### D2 — Brokered accounts are rows without tokens

`accounts` gets `credential_source` (`vault` default | `broker`), `broker` (a name from the D7 registry), and `external_ref jsonb` (opaque to Orbit; the broker adapter defines and validates its shape). No `access_token` or `refresh_token` ciphertext exists for these rows. Everything else of P6.7 stays: `owner`, tenant isolation, status, `account_events`. Linking is idempotent on `(tenant, broker, external_ref)`.

### D3 — Token fetch rules

- Tokens are fetched per run (and again on a `401` once), held in memory only, never logged and added to the run's redaction deny list (P8.4 D3).
- An in-process cache is allowed up to `expiresAt` minus `broker.token_cache_margin` (default 60 s). It is off by default (`broker.token_cache: false`) until the broker's rate limits and per-call billing are known (see open points). No shared cache, nothing in Postgres.
- `needs_reauth` maps to class `auth` and marks the account `dead` with reason `broker_needs_reauth`, which emits `account.dead` (P8.5 D5) so the host asks the user to reconnect through the broker widget. `provider_error` with `retryable` is class `transient`; `not_installed` is class `config`.

### D4 — Who runs the connect UI

The broker does. The host embeds the broker's widget (for Pipes, a WorkOS widget rendered with a WorkOS-issued short-lived widget token, minted by the host backend) `[unverified]`. Orbit's `/connect/*` pages are not used for `brokered` integrations. Two ways for Orbit to learn that a user connected:

1. **Link call (v1, simple):** after the widget finishes, the host calls `POST /v1/accounts/link {owner, integration, external_ref}`. Orbit verifies with `status()` that the link is `connected` before creating the account.
2. **Broker webhook (v2):** `POST /v1/brokers/{broker}/events` with signature check (`verifyEvent`), creating, killing or deleting accounts when the broker reports connect, reauth-needed or disconnect `[unverified]` event names.

The owner is still chosen by the host's backend (P8.5 D1); `external_ref.user_id` is what the host used when it minted the widget token, so the host is the only party that can pair an owner with a broker user.

### D5 — Integration config for brokered mode

`PUT /v1/integrations/{name}` accepts `mode: brokered`, `broker: workos`, `provider: <slug as configured in the broker>`, and no `client_id`, `client_secret`, `redirect_uris`: the OAuth client is configured in the broker's dashboard, so app verification (P6.9) happens there, not in Orbit. Orbit-side broker credentials are tenant secrets stored per P8.4 D2, referenced as `{ secret: NAME }`. Manifest example:

```yaml
kind: Integration
name: drive
spec:
  mode: brokered
  broker: workos
  provider: google-drive          # slug as shown in the WorkOS dashboard
  credentials: { secret: drive_broker_credentials }   # keys required are defined by the broker adapter
```

Connections and syncs reference such an account exactly as a native one (P8.4 D5, P8.5 D3); `POST /v1/syncs` needs no change.

### D6 — Discover, disconnect, delete

`GET /v1/accounts/{id}/discover` works unchanged (it uses the token provider). `DELETE /v1/accounts/{id}` for a brokered account deletes the Orbit row and pauses its syncs (P8.5 D6); it calls `revoke` only if the provider implements it and the host asks (`?revoke=true`), because the same broker link may be used by the host's other features. Orbit never deletes a broker link by default.

### D7 — Generic from the first line

Provider-specific code lives in `src/brokers/workos.ts` behind the D1 interface, selected by `broker` in the integration; `src/brokers/index.ts` is a registry like `connectors.ts`. Nothing outside `src/brokers/` imports the WorkOS SDK. A second broker is a new file plus tests against the shared contract test (D8).

### D8 — Tests

A broker contract test (fake broker) covering: token ok, `needs_reauth` kills the account once and emits one event, retryable error does not, token never appears in logs or run events, link is idempotent, owner cannot be set from the browser. The WorkOS adapter has its own tests against recorded fixtures; no live call in CI.

## Why not only brokered

Native mode stays: the single-operator CLI (`orbit auth`), providers the broker does not offer, and tenants that do not want a third party in the token path. Brokered mode removes OAuth maintenance, provider app verification work and refresh bugs for the providers the broker supports.

## Risks and tradeoffs

- A new availability dependency: a broker outage fails runs as `transient`; no tokens are cached beyond expiry (D3).
- Token custody sits with the broker; its terms and region apply.
- Scope control is the broker's: Orbit cannot request narrower scopes than the broker's provider configuration; `scopes` returned by `getAccessToken` are checked against the connector's needs and a mismatch is class `config`.

## Open points

- Exact WorkOS Pipes API: method names, the widget token mint call, webhook event names, whether a token response carries `expiresAt` and `scopes`, and the provider slugs. **Every WorkOS detail above is from memory and unverified**: I could not read their docs in this session. Check https://workos.com/docs/pipes before BINDING.
- Whether Pipes is per user or per organization in our case (`external_ref` has room for both).
- Whether link verification (D4.1) is enough, or we require the webhook path before launch.
- Broker rate limits and billing per token call and per connected user. This decides whether `broker.token_cache` defaults on, and is not yet known (see the pricing check: the public WorkOS pricing page does not list Pipes).
