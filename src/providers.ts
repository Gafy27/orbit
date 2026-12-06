import { z } from 'zod';
import { OrbitError, safeJson } from './error.ts';
import type { HttpClient } from './http.ts';
import { envName } from './schema.ts';

// P6.6 D9. One adapter per provider kind: everything a provider does differently lives here, so the token provider, the
// consent command and the config stay provider-free. Google and Notion are the two adapters of this phase.

export const PROVIDER_KINDS = ['google', 'notion'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

// ---- the config block: names of environment variables, never values (P6.7 D2) --------------------------------------

export const integrationName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only');

export const integrationSchema = z
  .strictObject({
    provider: z.enum(PROVIDER_KINDS),
    client_id_env: envName,
    client_secret_env: envName.optional(), // a Google Desktop-app client may have none (RFC 8252 section 8.5)
    scopes: z.array(z.string().min(1)).default([]),
    // P6.9 D1: who the consent screen is shown to. A public integration may ask only for scopes its provider does not
    // restrict (L1), so the public service never needs a security assessment.
    audience: z.enum(['personal', 'public']).default('personal'),
    // P6.9 D5: Google's Picker, shown after consent. The key is named, never held; the app id is the Cloud project number.
    picker: z.strictObject({ api_key_env: envName, app_id: z.string().regex(/^\d+$/, 'the Google Cloud project number') }).optional(),
  })
  .superRefine((c, ctx) => {
    const allowed = adapters[c.provider].publicScopes;
    const restricted = c.scopes.filter((s) => !allowed.includes(s));
    if (c.audience === 'public' && restricted.length > 0) {
      ctx.addIssue({ code: 'custom', message: `a public ${c.provider} integration may not ask for: ${restricted.join(' ')}`, path: ['scopes'] });
    }
    if (c.picker !== undefined && c.provider !== 'google') {
      ctx.addIssue({ code: 'custom', message: 'only a google integration has a picker', path: ['picker'] });
    }
    if (c.provider === 'google' && c.scopes.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'a google integration names at least one scope', path: ['scopes'] });
    }
    if (c.provider === 'notion') {
      if (c.client_secret_env === undefined) {
        ctx.addIssue({ code: 'custom', message: 'a notion integration needs client_secret_env: its token request is authenticated with it', path: ['client_secret_env'] });
      }
      if (c.scopes.length > 0) {
        ctx.addIssue({ code: 'custom', message: 'notion has no scopes: the person chooses the pages at consent', path: ['scopes'] });
      }
    }
  });
export type Integration = z.output<typeof integrationSchema>;

// An account reference in a source: `local:` and an integration name (the single-operator mode), or a vault id (P6.7 D3).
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

export interface Adapter {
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
  // Who granted access. Google asks Drive (or Gmail, for a mail-only grant); Notion's token reply names the workspace.
  // `scopes` are the integration's own scopes, the ones the grant must include.
  subject(http: HttpClient, tokens: Tokens, scopes: readonly string[]): Promise<Sent<Subject>>;
  // P8.5 D6: the request that revokes a refresh token at the provider. Absent where the provider documents no revoke.
  revoke?(refreshToken: string): { url: string; init: RequestInit };
}

const refusalBody = z.looseObject({
  error: z.string().optional(),
  error_description: z.string().optional(),
  code: z.string().optional(), // Notion's error envelope
  message: z.string().optional(),
});
// B-13: Notion's refused-refresh body is not on the pages read. Both shapes are treated as a refusal until a test says otherwise.
const refusalOf = (text: string): string | undefined => {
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
const parseTokens = (text: string): Tokens | undefined => {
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

// ---- Google (the Drive API's OAuth 2.0 endpoints, RFC 6749; Google's web-server and installed-app pages) ------------

const GOOGLE = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  // Drive's permission id is stable for a person and needs no `openid` scope (P6.8 D8 mentions the alternative).
  about: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)',
  // A grant with only Gmail scopes cannot call Drive's about. Gmail's profile names the mailbox, the subject of a mail grant.
  profile: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
  // A grant with only Sheets scopes (plus openid and userinfo.email) names the account from OpenID Connect's userinfo.
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
};
const userinfoReply = z.object({ sub: z.string().min(1), email: z.string().min(1) });
const aboutReply = z.object({ user: z.object({ emailAddress: z.string().min(1), permissionId: z.string().min(1) }) });
const profileReply = z.object({ emailAddress: z.string().min(1) });
const isGmailScope = (s: string): boolean => s.startsWith('https://www.googleapis.com/auth/gmail.');
const isDriveScope = (s: string): boolean => s.startsWith('https://www.googleapis.com/auth/drive');

const google: Adapter = {
  pkce: true,
  revoke: (refreshToken) => ({
    url: 'https://oauth2.googleapis.com/revoke',
    init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: refreshToken }).toString() },
  }),
  publicScopes: ['https://www.googleapis.com/auth/drive.file'], // non-sensitive: the app reads only the files a person picked
  authorize({ client, redirect, scopes, state, challenge }) {
    const url = new URL(GOOGLE.authorize);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      access_type: 'offline', // B-10: asked for explicitly, so a refresh token comes back
      prompt: 'consent', // B-12: forced on every consent, including a reconnect, until a test says it is not needed
      ...(challenge === undefined ? {} : { code_challenge: challenge, code_challenge_method: 'S256' }),
    }).toString();
    return url;
  },
  tokenRequest(client, grant) {
    const params: Record<string, string> =
      'refresh_token' in grant
        ? { grant_type: 'refresh_token', refresh_token: grant.refresh_token }
        : {
            grant_type: 'authorization_code',
            code: grant.code,
            redirect_uri: grant.redirect,
            ...(grant.verifier === undefined ? {} : { code_verifier: grant.verifier }),
          };
    const body = new URLSearchParams({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), ...params });
    return {
      url: GOOGLE.token,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(),
        redirect: 'manual',
      },
    };
  },
  parse: parseTokens,
  refusal: refusalOf,
  async subject(http, tokens, scopes) {
    const mailOnly = scopes.some(isGmailScope) && !scopes.some(isDriveScope);
    const driveOrMail = scopes.some(isGmailScope) || scopes.some(isDriveScope);
    return call(
      http,
      'account lookup',
      driveOrMail ? (mailOnly ? GOOGLE.profile : GOOGLE.about) : GOOGLE.userinfo,
      { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' }, redirect: 'manual' },
      (text) => {
        if (!driveOrMail) {
          const r = userinfoReply.safeParse(safeJson(text));
          return r.success ? { id: r.data.sub, label: r.data.email } : undefined;
        }
        // The mailbox address is the subject of a mail grant: Gmail has no permission id to offer.
        if (mailOnly) {
          const r = profileReply.safeParse(safeJson(text));
          return r.success ? { id: r.data.emailAddress, label: r.data.emailAddress } : undefined;
        }
        const r = aboutReply.safeParse(safeJson(text));
        return r.success ? { id: r.data.user.permissionId, label: r.data.user.emailAddress } : undefined;
      },
      refusalOf,
    );
  },
};

// ---- Notion (public integration, OAuth 2.0 with a client secret; developers.notion.com) ---------------------------------

const NOTION = {
  authorize: 'https://api.notion.com/v1/oauth/authorize',
  token: 'https://api.notion.com/v1/oauth/token',
};

const notion: Adapter = {
  pkce: false, // B-11: Notion's pages read do not describe PKCE, so none is sent
  publicScopes: [], // Notion has no scopes
  authorize({ client, redirect, state }) {
    const url = new URL(NOTION.authorize);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      owner: 'user', // the person chooses the pages they share
      state,
    }).toString();
    return url;
  },
  tokenRequest(client, grant) {
    const body = 'refresh_token' in grant
      ? { grant_type: 'refresh_token', refresh_token: grant.refresh_token }
      : { grant_type: 'authorization_code', code: grant.code, redirect_uri: grant.redirect };
    return {
      url: NOTION.token,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${client.id}:${client.secret ?? ''}`).toString('base64')}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'manual',
      },
    };
  },
  parse: parseTokens,
  refusal: refusalOf,
  async subject(_http, tokens) {
    return tokens.subject === undefined
      ? { ok: false, reason: 'the reply names no workspace' }
      : { ok: true, value: tokens.subject };
  },
};

export const adapters: Record<ProviderKind, Adapter> = { google, notion };
