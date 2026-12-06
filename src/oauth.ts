import { z } from 'zod';
import { OrbitError, safeJson } from './error.ts';
import type { HttpClient } from './http.ts';

// P6.6 D9, P9.1 D3. The OAuth shapes every provider adapter fills in, and the one exchange they share. Nothing here names a
// provider. Adapters import this module, never providers.ts, so the adapter graph can load without a cycle.

// ---- names of an integration and an account reference (P6.7 D2, P6.9 D2) --------------------------------------------

export const integrationName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only');

export const accountRef = z
  .string()
  .regex(/^(local:[A-Za-z0-9][A-Za-z0-9._-]*|acct_[A-Za-z0-9_-]+)$/, 'local:<integration>, or an acct_ id');

// ---- the adapter -----------------------------------------------------------------------------------------------------

export interface Client {
  id: string;
  secret?: string;
}
export interface Subject {
  id: string; // the provider's stable id
  label: string; // for people: the email or name; never a token
}
export interface Tokens {
  access_token: string;
  expires_in?: number; // absent: the provider did not say, so the next use renews (see grant.ts)
  refresh_token?: string; // present on a consent; a refresh may or may not replace it
  scope?: string; // the scopes the provider actually granted, space-separated, when it says
  subject?: Subject; // when the token reply names one
}
export type Sent<T> = { ok: true; value: T } | { ok: false; reason: string };
export type Grant = { code: string; verifier?: string; redirect: string } | { refresh_token: string };

export interface ProviderAdapter {
  // B-11: PKCE is sent only where the provider accepts it.
  readonly pkce: boolean;
  // P6.9 L1: the scopes a public integration may ask for. Everything else is restricted or sensitive, and needs verification.
  readonly publicScopes: readonly string[];
  authorize(a: { client: Client; redirect: string; scopes: string[]; state: string; challenge?: string }): URL;
  // The token endpoint request for a code exchange or a refresh.
  tokenRequest(client: Client, grant: Grant): { url: string; init: RequestInit };
  // Undefined for a reply that is not a token reply.
  parse(text: string): Tokens | undefined;
  // The reason, when the reply refuses the grant (`invalid_grant`); undefined otherwise.
  refusal(text: string): string | undefined;
  // Who granted access: the provider's own account endpoint, or the token reply when the reply names one.
  // `scopes` are the integration's own scopes, the ones the grant must include.
  subject(http: HttpClient, tokens: Tokens, scopes: readonly string[]): Promise<Sent<Subject>>;
  // P8.5 D6: the request that revokes a refresh token at the provider. Absent where the provider documents no revoke.
  revoke?(refreshToken: string): { url: string; init: RequestInit };
  // P9.1 D3: why this provider refuses an integration's settings, beyond the generic checks: the field and the message.
  check?(c: { scopes: readonly string[]; client_secret_env?: string | undefined }): { path: string; message: string }[];
  // P6.9 D5: the provider's Picker, when it has one. `appId` is the app id its settings must hold; `page` is the served page.
  picker?: { appId: z.ZodType<string>; page(cfg: { token: string; key: string; appId: string }): string };
}

const refusalBody = z.looseObject({
  error: z.string().optional(),
  error_description: z.string().optional(),
  code: z.string().optional(), // a second error envelope some providers use
  message: z.string().optional(),
});
// B-13: a provider's refused-refresh body is not on every page read. Both shapes are treated as a refusal until a test says otherwise.
export const refusalOf = (text: string): string | undefined => {
  const b = refusalBody.safeParse(safeJson(text)).data;
  if (b === undefined) return undefined;
  if (b.error === 'invalid_grant' || b.code === 'invalid_grant') return (b.error_description ?? b.message ?? 'invalid_grant').slice(0, 200);
  return undefined;
};

const tokenReply = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().nonnegative().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  workspace_id: z.string().min(1).optional(),
  workspace_name: z.string().optional(),
});
export const parseTokens = (text: string): Tokens | undefined => {
  const r = tokenReply.safeParse(safeJson(text));
  if (!r.success) return undefined;
  const d = r.data;
  return {
    access_token: d.access_token,
    expires_in: d.expires_in,
    refresh_token: d.refresh_token,
    scope: d.scope,
    subject: d.workspace_id === undefined ? undefined : { id: d.workspace_id, label: d.workspace_name ?? d.workspace_id },
  };
};

// ---- one exchange with a provider, retried on transient answers (http.ts). Shared by every adapter and by the token provider.

export async function call<T>(
  http: HttpClient,
  what: string,
  url: string,
  init: RequestInit,
  read: (text: string) => T | undefined,
  refusal: (text: string) => string | undefined,
): Promise<Sent<T>> {
  return http.retrying<Sent<T>>(what, async () => {
    const r = await http.exchange(url, init);
    if (r.ok) {
      const value = read(r.text);
      if (value === undefined) throw new OrbitError('source', `${url} replied with an unexpected body`);
      return { done: true, value: { ok: true, value } };
    }
    // A refusal is an answer, not a failure: the caller decides what it means for the account (P6.6 D7).
    const reason = refusal(r.text);
    if (reason !== undefined) return { done: true, value: { ok: false, reason } };
    const bad = http.classify(r);
    if (bad === undefined) throw new OrbitError('internal', `${url}: a failed reply was not classified`);
    if ('refused' in bad) throw http.refusedError(bad);
    return bad;
  });
}

