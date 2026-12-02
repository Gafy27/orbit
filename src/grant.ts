import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Credential } from './auth.ts';
import type { Env } from './config.ts';
import { OrbitError, safeJson } from './error.ts';
import { httpClient, type HttpClient } from './http.ts';
import { envName } from './schema.ts';

// P6.6. A person consents once; Orbit renews the access token without that person. `orbit auth NAME` (consent) writes an
// encrypted grant; `grantCredential` (the Credential seam of auth.ts) hands out access tokens and never a refresh token.

// The consent and token endpoints of each provider (RFC 6749, Google's OAuth 2.0 pages). A provider is added here and in
// `providers` only; nothing else names one.
const providers = {
  gdrive: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    account: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
  },
} as const;
const providerNames = Object.keys(providers) as [keyof typeof providers, ...(keyof typeof providers)[]];

// ---- the config block: the names of environment variables, never values (P1.1 D3) ----------------------------------

export const credentialName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only');
export const credentialSchema = z.strictObject({
  provider: z.enum(providerNames),
  client_id_env: envName,
  client_secret_env: envName.optional(), // a Desktop-app client may have no secret (RFC 8252 section 8.5)
  scopes: z.array(z.string().min(1)).min(1),
});
export type CredentialConfig = z.output<typeof credentialSchema>;

// ---- the store: one sealed file per credential, under <state>/tokens/ (D4) ---------------------------------------

// What the store holds. The refresh token is here and nowhere else; `dead` is set when the provider refuses a refresh.
const storedGrant = z.strictObject({
  provider: z.enum(providerNames),
  account: z.string().min(1),
  scopes: z.array(z.string().min(1)).min(1),
  refresh_token: z.string().min(1),
  access: z.strictObject({ token: z.string().min(1), expires_at: z.number() }).optional(),
  dead: z.strictObject({ reason: z.string(), at: z.number() }).optional(),
});
type Stored = z.output<typeof storedGrant>;
type Access = NonNullable<Stored['access']>;

// AES-256-GCM. The credential's name is bound as associated data, so a file moved to another name does not open.
const sealed = z.strictObject({ v: z.literal(1), iv: z.base64(), tag: z.base64(), data: z.base64() });
const KEY_ENV = 'ORBIT_TOKEN_KEY';

const keyFrom = (env: Env): Buffer => {
  const raw = env[KEY_ENV];
  const key = raw !== undefined && z.base64().safeParse(raw).success ? Buffer.from(raw, 'base64') : undefined;
  if (key === undefined || key.length !== 32) {
    throw new OrbitError('config', `${KEY_ENV} must hold 32 random bytes in base64 (create one with: openssl rand -base64 32)`);
  }
  return key;
};

const seal = (key: Buffer, cred: string, grant: Stored): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(cred));
  const data = Buffer.concat([cipher.update(JSON.stringify(grant), 'utf8'), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
};

const open = (key: Buffer, cred: string, text: string, file: string): Stored => {
  const envelope = sealed.safeParse(safeJson(text));
  if (!envelope.success) throw new OrbitError('state', `${file} is not a token file Orbit wrote`);
  let plain: unknown;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.data.iv, 'base64'));
    decipher.setAAD(Buffer.from(cred));
    decipher.setAuthTag(Buffer.from(envelope.data.tag, 'base64'));
    const bytes = Buffer.concat([decipher.update(Buffer.from(envelope.data.data, 'base64')), decipher.final()]);
    plain = safeJson(bytes.toString('utf8'));
  } catch {
    throw new OrbitError('config', `${KEY_ENV} does not open the token file for '${cred}'`);
  }
  const grant = storedGrant.safeParse(plain);
  if (!grant.success) throw new OrbitError('state', `${file} holds no valid grant`);
  return grant.data;
};

const ioError = (file: string, e: unknown): OrbitError =>
  new OrbitError('state', `cannot use token file ${file}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });

const fileFor = (stateDir: string, cred: string): string => join(stateDir, 'tokens', `${cred}.json`);

// `undefined` when no grant is stored yet.
function readStored(file: string, cred: string, key: Buffer): Stored | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw ioError(file, e);
  }
  return open(key, cred, text, file);
}

// Temp file with mode 600, fsync, rename (P1.3 D1): a crash leaves the old grant or the new one, never a mix.
function writeStored(file: string, cred: string, key: Buffer, grant: Stored): void {
  const body = seal(key, cred, grant);
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    rmSync(tmp, { force: true });
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    throw ioError(file, e);
  }
}

// ---- the token endpoint -----------------------------------------------------------------------------------------

const tokenReply = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().nonnegative().optional(), // absent: treated as already expiring, so the next call renews
  refresh_token: z.string().min(1).optional(), // a refresh may rotate the refresh token; a consent always has one
});
const accountReply = z.object({ user: z.object({ emailAddress: z.string().min(1) }) });
const refusalBody = z.looseObject({ error: z.string().optional(), error_description: z.string().optional() });

type Sent<T> = { ok: true; value: T } | { ok: false; reason: string };

const post = (params: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
  body: new URLSearchParams(params).toString(),
  redirect: 'manual',
});

// One call to a provider endpoint, retried on transient failures (http.ts). `invalid_grant` is an answer, not a failure:
// the grant is dead, and the caller records it. Any other refusal is final and thrown.
async function send<T>(http: HttpClient, what: string, url: string, init: RequestInit, read: (text: string) => T | undefined): Promise<Sent<T>> {
  return http.retrying<Sent<T>>(what, async () => {
    const r = await http.exchange(url, init);
    if (r.ok) {
      const value = read(r.text);
      if (value === undefined) throw new OrbitError('source', `${url} replied with an unexpected body`);
      return { done: true, value: { ok: true, value } };
    }
    const body = refusalBody.safeParse(safeJson(r.text)).data;
    if (body?.error === 'invalid_grant') {
      return { done: true, value: { ok: false, reason: (body.error_description ?? 'invalid_grant').slice(0, 200) } };
    }
    const bad = http.classify(r);
    if (bad === undefined) throw new OrbitError('internal', `${url}: a failed reply was not classified`);
    if ('refused' in bad) throw http.refusedError(bad);
    return bad;
  });
}

const tokenOf = (text: string) => {
  const parsed = tokenReply.safeParse(safeJson(text));
  return parsed.success ? parsed.data : undefined;
};
const accountOf = (text: string) => {
  const parsed = accountReply.safeParse(safeJson(text));
  return parsed.success ? parsed.data.user.emailAddress : undefined;
};
const expiring = (t: z.output<typeof tokenReply>): Access => ({
  token: t.access_token,
  expires_at: Date.now() + (t.expires_in ?? 0) * 1000,
});

const need = (env: Env, name: string): string => {
  const value = env[name];
  if (!value) throw new OrbitError('config', `environment variable ${name} is not set`);
  return value;
};
const clientParams = (cfg: CredentialConfig, env: Env): Record<string, string> =>
  cfg.client_secret_env
    ? { client_id: need(env, cfg.client_id_env), client_secret: need(env, cfg.client_secret_env) }
    : { client_id: need(env, cfg.client_id_env) };

const reauth = (cred: string, why: string): OrbitError =>
  new OrbitError('auth', `grant '${cred}': ${why}. Run: orbit auth ${cred}`, { details: { credential: cred, command: `orbit auth ${cred}` } });

// ---- the Credential seam (auth.ts): Get and Recover, with one renewal at a time per grant (P6.6 D5, D6) ---------

// Renew a few minutes before expiry (P6.6 D5). Not a setting.
const EXPIRY_MARGIN_MS = 5 * 60_000;
const fresh = (a: Access): boolean => a.expires_at - Date.now() > EXPIRY_MARGIN_MS;

// One access token and one renewal in flight per grant in this process. The store file is the grant's identity.
const live = new Map<string, Access>();
const pending = new Map<string, Promise<Access>>();

export interface GrantDeps {
  env: Env;
  stateDir: string;
  fetch?: typeof fetch;
  retry?: unknown; // the retry budget (http.ts retryPolicy); tests pass a fast one
}

export function grantCredential(cred: string, cfg: CredentialConfig, deps: GrantDeps): Credential {
  const provider = providers[cfg.provider];
  const key = keyFrom(deps.env);
  const client = clientParams(cfg, deps.env);
  const file = fileFor(deps.stateDir, cred);
  const http = httpClient({ label: `${cred} (${cfg.provider})`, fetch: deps.fetch, retry: deps.retry });

  // Refreshes with the stored refresh token. A fresh access token already on disk is used unless `force` refuses it.
  async function renew(force: boolean): Promise<Access> {
    const stored = readStored(file, cred, key);
    if (!stored) throw reauth(cred, 'no grant is stored');
    if (stored.dead) throw reauth(cred, `the grant is dead (${stored.dead.reason})`);
    if (!force && stored.access && fresh(stored.access)) return stored.access;

    const sent = await send(http, 'refresh', provider.token, post({ ...client, grant_type: 'refresh_token', refresh_token: stored.refresh_token }), tokenOf);
    if (!sent.ok) {
      writeStored(file, cred, key, { ...stored, access: undefined, dead: { reason: sent.reason, at: Date.now() } });
      throw reauth(cred, `Google refused the refresh (${sent.reason})`);
    }
    const access = expiring(sent.value);
    writeStored(file, cred, key, { ...stored, refresh_token: sent.value.refresh_token ?? stored.refresh_token, access, dead: undefined });
    return access;
  }

  // Joins the renewal in flight, if any: a caller that arrives during a refresh waits for it and uses its result.
  const obtain = (force: boolean): Promise<Access> => {
    const running = pending.get(file);
    if (running) return running;
    const have = live.get(file);
    if (!force && have && fresh(have)) return Promise.resolve(have);
    const next = renew(force)
      .then((a) => {
        live.set(file, a);
        return a;
      })
      .finally(() => pending.delete(file));
    pending.set(file, next);
    return next;
  };

  return {
    async headers() {
      return { Authorization: `Bearer ${(await obtain(false)).token}` };
    },
    async recover(sent) {
      // Another job already renewed the token this request used: retry with that one, without a second refresh (D6).
      const have = live.get(file);
      if (!pending.has(file) && have && sent.Authorization !== `Bearer ${have.token}`) return true;
      await obtain(true);
      return true;
    },
  };
}

// ---- consent: `orbit auth NAME`, the loopback redirect with PKCE (P6.6 D2) -----------------------------------------

// How long the operator has to finish the browser step. A wait, not a retry: the command exits when it passes.
const CONSENT_WAIT_MS = 5 * 60_000;

export interface ConsentDeps extends GrantDeps {
  log: (event: Record<string, unknown>) => void;
  openUrl?: (url: string) => void; // the system browser; the URL is logged too, for a headless host
  waitMs?: number;
}

interface Redirect {
  code?: string;
  state?: string;
  error?: string;
}

// The redirect listener on 127.0.0.1 at an unused port. The first request to `/` is the redirect.
async function listenForRedirect(): Promise<{ server: ReturnType<typeof createServer>; redirect: string; back: Promise<Redirect> }> {
  let answer: (r: Redirect) => void = () => {};
  const back = new Promise<Redirect>((ok) => (answer = ok));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/') {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
    res.end('Orbit has the answer. Close this tab and return to the terminal.\n');
    answer({
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
      error: url.searchParams.get('error') ?? undefined,
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  return { server, redirect: `http://127.0.0.1:${port}/`, back };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new OrbitError('auth', `no consent within ${Math.round(ms / 1000)} seconds`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

// Returns the account whose grant is now stored. Prints no token, code, verifier or refresh token.
export async function consent(cred: string, cfg: CredentialConfig, deps: ConsentDeps): Promise<string> {
  const provider = providers[cfg.provider];
  const key = keyFrom(deps.env);
  const client = clientParams(cfg, deps.env);
  const file = fileFor(deps.stateDir, cred);
  const http = httpClient({ label: `${cred} (${cfg.provider})`, fetch: deps.fetch, retry: deps.retry });

  const verifier = randomBytes(32).toString('base64url'); // RFC 7636: 43 characters, S256 below
  const state = randomBytes(16).toString('base64url');
  const { server, redirect, back } = await listenForRedirect();
  try {
    const url = new URL(provider.authorize);
    url.search = new URLSearchParams({
      client_id: need(deps.env, cfg.client_id_env),
      redirect_uri: redirect,
      response_type: 'code',
      scope: cfg.scopes.join(' '),
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      access_type: 'offline', // B-10: asked for explicitly, so a refresh token comes back
      prompt: 'consent',
    }).toString();
    deps.log({ event: 'auth_waiting', credential: cred, url: url.href });
    deps.openUrl?.(url.href);

    const reply = await within(back, deps.waitMs ?? CONSENT_WAIT_MS);
    if (reply.error !== undefined) throw new OrbitError('auth', `consent was not given: ${reply.error}`);
    if (reply.state !== state || reply.code === undefined) {
      throw new OrbitError('auth', 'the redirect did not carry this command\'s state and a code; nothing was stored');
    }

    const sent = await send(http, 'code exchange', provider.token, post({ ...client, grant_type: 'authorization_code', code: reply.code, code_verifier: verifier, redirect_uri: redirect }), tokenOf);
    if (!sent.ok) throw new OrbitError('auth', `Google refused the authorization code (${sent.reason})`);
    if (sent.value.refresh_token === undefined) {
      throw new OrbitError('auth', `Google sent no refresh token. Remove Orbit's access at https://myaccount.google.com/permissions and run orbit auth ${cred} again`);
    }

    const access = expiring(sent.value);
    const who = await send(http, 'account lookup', provider.account, { headers: { Authorization: `Bearer ${access.token}` } }, accountOf);
    if (!who.ok) throw new OrbitError('auth', `Google refused the account lookup (${who.reason})`);

    writeStored(file, cred, key, { provider: cfg.provider, account: who.value, scopes: cfg.scopes, refresh_token: sent.value.refresh_token, access });
    live.delete(file); // a token cached from an earlier grant is not this one
    deps.log({ event: 'auth_stored', credential: cred, account: who.value });
    return who.value;
  } finally {
    server.close();
  }
}
