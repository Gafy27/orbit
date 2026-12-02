import { z } from 'zod';
import type { Env } from './config.ts';
import { OrbitError, safeJson } from './error.ts';
import type { HttpClient } from './http.ts';
import { envName, headerName, isOwnHeader, secureUrl } from './schema.ts';

// P7.5 D2, D3. How a destination proves who it is. The job file names environment variables, never a secret value:
// every `*_env` field is checked by config.ts, and a literal secret field is not in the schema, so it is refused at load.

export const auth = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('bearer'), token_env: envName }),
  z.strictObject({
    kind: z.literal('api_key'),
    header: headerName.refine((h) => !isOwnHeader(h), 'Authorization and Content-Type are set by the auth kind and the body'),
    key_env: envName,
  }),
  z.strictObject({ kind: z.literal('basic'), user_env: envName, password_env: envName }),
  z.strictObject({
    kind: z.literal('oauth'),
    // RFC 6749 section 4.4. The refresh grant (a person's consent, stored by P6.6) is not built yet.
    grant: z.literal('client_credentials'),
    token_url: secureUrl,
    scope: z.string().min(1).optional(),
    client_id_env: envName,
    client_secret_env: envName,
  }),
]);
export type Auth = z.output<typeof auth>;
type OAuth = Extract<Auth, { kind: 'oauth' }>;

// The header names an auth kind sends, known without any secret. A dry run lists these.
export const authHeaderNames = (a: Auth): string[] => {
  if (a.kind === 'none') return [];
  return a.kind === 'api_key' ? [a.header] : ['Authorization'];
};

// What a request needs from the credential. `headers` is asked per request, so a renewed token is the one sent.
export interface Credential {
  headers(): Promise<Record<string, string>>;
  // A 401 came back for the request that sent `sent`. True when the token was renewed and the request may go again once.
  recover(sent: Record<string, string>): Promise<boolean>;
}

// P6.6 D5: renew this long before expiry. One constant, not a knob.
const EXPIRY_SKEW_MS = 120_000;

const need = (env: Env, name: string): string => {
  const value = env[name];
  if (!value) throw new OrbitError('config', `environment variable ${name} is not set`);
  return value;
};

const fixed = (headers: Record<string, string>): Credential => ({
  headers: async () => headers,
  recover: async () => false, // a static credential cannot be renewed: a 401 is final
});

export function credential(a: Auth, env: Env, http: HttpClient): Credential {
  switch (a.kind) {
    case 'none':
      return fixed({});
    case 'bearer':
      return fixed({ Authorization: `Bearer ${need(env, a.token_env)}` });
    case 'api_key':
      return fixed({ [a.header]: need(env, a.key_env) });
    case 'basic': {
      const user = need(env, a.user_env);
      if (user.includes(':')) throw new OrbitError('config', `${a.user_env} holds a colon, which RFC 7617 user IDs cannot contain`);
      return fixed({ Authorization: basic(user, need(env, a.password_env)) });
    }
    case 'oauth':
      return clientCredentials(a, need(env, a.client_id_env), need(env, a.client_secret_env), http);
  }
}

const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

// ---- client credentials (RFC 6749 section 4.4), a P6.6 adapter with Get and Recover but no Auth -----------

const tokenReply = z.looseObject({
  access_token: z.string().min(1),
  token_type: z.string().regex(/^bearer$/i).optional(), // Orbit sends Bearer, so any other type is not usable
  expires_in: z.coerce.number().positive().optional(), // seconds; absent means no expiry is known
});

interface Issued {
  token: string;
  expires_at: number;
}

// The process-wide store (P6.6 D6): one token per credential, and at most one token request in flight for it. Two jobs
// that name the same credential share both, so they do not stampede the token endpoint. Keyed by what identifies the
// grant, never by the secret.
const issued = new Map<string, Issued>();
const pending = new Map<string, Promise<Issued>>();

function clientCredentials(a: OAuth, clientId: string, secret: string, http: HttpClient): Credential {
  const key = JSON.stringify([a.token_url, a.scope ?? '', clientId]);
  // RFC 6749 section 2.3.1: the id and the secret are form-encoded, then sent as HTTP Basic.
  const authorization = basic(encodeURIComponent(clientId), encodeURIComponent(secret));
  const form = new URLSearchParams({ grant_type: 'client_credentials', ...(a.scope && { scope: a.scope }) }).toString();

  // No refresh token is asked for or kept (RFC 6749 section 4.4.3). Transient failures retry; a refusal is final.
  const request = (): Promise<Issued> =>
    http.retrying<Issued>('token request', async () => {
      const r = await http.exchange(a.token_url, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form,
        redirect: 'manual',
      });
      if (r.ok) {
        const reply = tokenReply.safeParse(safeJson(r.text));
        if (!reply.success) throw new OrbitError('destination', `${a.token_url} replied without a usable access token`);
        const { access_token, expires_in } = reply.data;
        return { done: true, value: { token: access_token, expires_at: expires_in === undefined ? Infinity : Date.now() + expires_in * 1000 } };
      }
      const bad = http.classify(r);
      if (bad === undefined) throw new OrbitError('internal', `${a.token_url}: a failed reply was not classified`);
      if ('refused' in bad) throw http.refusedError(bad);
      return bad;
    });

  // One request at a time per credential: a caller that arrives while one is in flight waits for it.
  const obtain = (): Promise<Issued> => {
    const running = pending.get(key);
    if (running) return running;
    const next = request()
      .then((i) => {
        issued.set(key, i);
        return i;
      })
      .finally(() => pending.delete(key));
    pending.set(key, next);
    return next;
  };

  return {
    async headers() {
      const have = issued.get(key);
      const i = have && have.expires_at - Date.now() > EXPIRY_SKEW_MS ? have : await obtain();
      return { Authorization: `Bearer ${i.token}` };
    },
    async recover(sent) {
      // The request used a token that has since been renewed (by another job): retry with the current one.
      const have = issued.get(key);
      if (have && sent.Authorization !== `Bearer ${have.token}`) return true;
      await obtain();
      return true;
    },
  };
}
