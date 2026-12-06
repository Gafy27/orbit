import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Env } from './config.ts';
import { clientOf, expiring, redeem, type Change, type Log } from './grant.ts';
import { OrbitError, safeJson } from './error.ts';
import { httpClient, type HttpClient } from './http.ts';
import { findProvider, integrationName, providerOf, type Integration } from './providers.ts';
import { envName } from './schema.ts';
import { openVault, selection, type Fields, type Public } from './vault.ts';

// P6.9 D5. The ids the browser posts back from the Picker, and the most a body may hold.
const pickBody = z.strictObject({ ids: selection });
const PICK_BODY_MAX = 64 * 1024;

// P6.8. A host's backend starts a consent with a server key; the user's browser visits only the start and callback pages.
// Sessions, attempts and the event outbox are kept in memory: a restart drops them (a known gap, see the P6.8 changelog).

// ---- the config block (P6.8 D1): names of environment variables, never values --------------------------------------------

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const publicBase = z
  .url()
  .refine((u) => new URL(u).protocol === 'https:' || LOOPBACK.includes(new URL(u).hostname), 'https, except on a loopback address')
  .transform((u) => u.replace(/\/+$/, ''));

export const connectSchema = z.strictObject({
  bind: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535), // 0 picks a free port
  public_base_url: publicBase, // every redirect URI is built from this; it must match the one registered at each provider
  return_origins: z.array(z.url().transform((u) => new URL(u).origin)).min(1),
  events_url: z.url(),
  events_key_env: envName,
  server_keys_env: z.array(envName).min(1).max(2), // two at once, so a key can be rotated
});
export type ConnectConfig = z.output<typeof connectSchema>;

// ---- fixed by this design, not knobs ------------------------------------------------------------------------------------

const SESSION_MS = 10 * 60_000; // a start URL lives minutes (P6.8 D3)
const COOKIE = 'orbit_connect'; // the browser binding (P6.8 D3)
const SEND_EVERY_MS = 5_000; // the outbox is tried this often
const BODY_MAX = 4_096;
const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/connect';
const GENERIC = 'This link cannot be used. Start the connection again from the application.';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const need = (env: Env, name: string): string => {
  const value = env[name];
  if (!value) throw new OrbitError('config', `environment variable ${name} is not set`);
  return value;
};

// ---- the outbox (P6.8 D7): every change, signed when it is sent; a host can also read the list ---------------------------

export interface Event extends Change {
  id: string;
  at: string;
}

export class Outbox {
  private readonly rows: { event: Event; delivered: boolean }[] = [];

  add(change: Change): void {
    this.rows.push({ event: { ...change, id: randomUUID(), at: new Date().toISOString() }, delivered: false });
  }
  list(): Event[] {
    return this.rows.map((r) => r.event);
  }
  pending(): { event: Event; delivered: boolean }[] {
    return this.rows.filter((r) => !r.delivered);
  }
}

// ---- the consent sessions (P6.8 D3) -------------------------------------------------------------------------------------

interface Session {
  sid: string;
  integration: string;
  owner: string;
  return_to: string;
  account_id?: string; // a reconnect of this account (P6.8 D6)
  expires: number;
  started: boolean;
  used: boolean;
  cookie?: string; // sha of the browser cookie set at start
  verifier?: string; // the PKCE verifier, where the provider takes one
  pick?: { account: string; token: string }; // P6.9 D5: set after consent while the Picker is open; the token lives only here
}

const sessionBody = z.strictObject({
  integration: integrationName,
  owner: z.string().min(1).max(256),
  return_to: z.url(),
  account_id: z.string().regex(/^acct_[A-Za-z0-9_-]+$/).optional(),
});

export interface ConnectDeps {
  env: Env;
  stateDir: string;
  integrations: Record<string, Integration>;
  outbox: Outbox;
  log: Log;
  stop: AbortSignal;
  fetch?: typeof fetch;
  sendEveryMs?: number; // a test seam; the outbox is tried every SEND_EVERY_MS
}

// Starts the listener and the outbox sender. `close` stops both.
export async function startConnect(cfg: ConnectConfig, deps: ConnectDeps): Promise<{ port: number; close(): Promise<void> }> {
  const keys = cfg.server_keys_env.map((n) => sha(need(deps.env, n)));
  const eventKey = need(deps.env, cfg.events_key_env);
  const redirect = `${cfg.public_base_url}/connect/callback`;
  const origins = new Set(cfg.return_origins);
  const sessions = new Map<string, Session>(); // keyed by sha of the session id
  const byState = new Map<string, string>(); // sha of the state -> sha of the session id
  const httpFor = (label: string): HttpClient => httpClient({ label, fetch: deps.fetch });
  // P6.9: each integration's Picker developer key, read once so a missing variable stops the listener, not a person's consent.
  const pickerKeys = new Map(Object.entries(deps.integrations).flatMap(([n, i]) => (i.picker === undefined ? [] : [[n, need(deps.env, i.picker.api_key_env)] as const])));

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const page = (res: ServerResponse, status: number, text: string) => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`${text}\n`);
  };
  // The return address carries an outcome and, on success, the account id. These are hints, not proof (P6.8 D5).
  const endCookie = `${COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}`;
  const returnUrl = (s: Session, outcome: 'success' | 'denied' | 'error', account?: string): string => {
    const to = new URL(s.return_to);
    to.search = new URLSearchParams({ session: s.sid, outcome, ...(account === undefined ? {} : { account }) }).toString();
    return to.href;
  };
  const back = (res: ServerResponse, s: Session, outcome: 'success' | 'denied' | 'error', account?: string) => {
    res.writeHead(302, { Location: returnUrl(s, outcome, account), 'Cache-Control': 'no-store', 'Set-Cookie': endCookie });
    res.end();
  };
  // A fresh browser cookie, bound to the session. Start sets one; the Picker step sets another, so the cookie outlasts a slow consent.
  const bind = (s: Session): string => {
    const cookie = randomBytes(32).toString('base64url');
    s.cookie = sha(cookie);
    return `${COOKIE}=${cookie}; ${COOKIE_ATTRS}; Max-Age=${SESSION_MS / 1000}`;
  };
  const cookieOf = (req: IncomingMessage): string | undefined =>
    (req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);
  const bound = (req: IncomingMessage, s: Session): boolean => {
    const jar = cookieOf(req);
    return jar !== undefined && s.cookie === sha(jar);
  };
  const authorized = (req: IncomingMessage): boolean => {
    const got = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    return got !== undefined && keys.includes(sha(got));
  };
  const readBody = async (req: IncomingMessage, max = BODY_MAX): Promise<string | undefined> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > max) return undefined;
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  };

  // GET /connect/start/:sid. One use: the session is marked started, the browser gets a cookie, and goes to the provider.
  const start = (res: ServerResponse, sid: string) => {
    const s = sessions.get(sha(sid));
    const integ = s === undefined ? undefined : deps.integrations[s.integration];
    if (s === undefined || integ === undefined || s.started || s.used || Date.now() > s.expires) return page(res, 400, GENERIC);
    s.started = true;
    const adapter = providerOf(integ.provider);
    const state = randomBytes(32).toString('base64url');
    s.verifier = adapter.pkce ? randomBytes(32).toString('base64url') : undefined; // B-11: only where the provider takes PKCE
    byState.set(sha(state), sha(sid));
    const challenge = s.verifier === undefined ? undefined : createHash('sha256').update(s.verifier).digest('base64url');
    const url = adapter.authorize({ client: clientOf(integ, deps.env), redirect, scopes: integ.scopes, state, challenge });
    res.writeHead(302, {
      Location: url.href,
      'Cache-Control': 'no-store',
      'Set-Cookie': bind(s),
    });
    res.end();
  };

  // GET /connect/callback. The state finds the attempt, the cookie proves the browser, and the attempt is used at once so a replay finds nothing.
  const callback = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const state = url.searchParams.get('state');
    const sid = state === null ? undefined : byState.get(sha(state));
    const s = sid === undefined ? undefined : sessions.get(sid);
    if (s === undefined || state === null || !bound(req, s) || !s.started || s.used || Date.now() > s.expires) {
      return page(res, 400, GENERIC);
    }
    s.used = true;
    const denied = url.searchParams.get('error');
    if (denied !== null) return back(res, s, 'denied');
    const code = url.searchParams.get('code');
    const integ = deps.integrations[s.integration];
    if (code === null || integ === undefined) return back(res, s, 'error');

    try {
      const http = httpFor(`${s.integration} (${integ.provider})`);
      const { tokens, subject } = await redeem(integ, deps.env, http, { code, verifier: s.verifier, redirect }, 'start the connection again');
      const vault = openVault(deps.stateDir, deps.env);
      // P6.8 D6: a reconnect keeps the account id and refuses another subject; a new consent joins the account of the same subject.
      const id = s.account_id ?? vault.find(s.integration, s.owner, subject.id);
      const current = id === undefined ? undefined : vault.read(id);
      const gone = s.account_id !== undefined && current === undefined; // a reconnect never resurrects a deleted account
      if (gone || (current !== undefined && (current.owner !== s.owner || current.subject.id !== subject.id))) {
        deps.log({ event: 'connect', outcome: 'error', reason: gone ? 'account_gone' : 'subject_mismatch', account: id });
        return back(res, s, 'error');
      }
      const now = Date.now();
      const accountId = id ?? `acct_${randomBytes(16).toString('base64url')}`;
      const next: Fields = {
        integration: s.integration,
        provider: integ.provider,
        owner: s.owner,
        subject,
        scopes: integ.scopes,
        selection: current?.selection, // a reconnect keeps what the person picked (P6.9 D2)
        refresh_token: tokens.refresh_token,
        access: expiring(tokens),
        status: 'active',
        connected_at: current?.connected_at ?? now,
        refreshed_at: now,
      };
      if (!vault.write(accountId, current?.version ?? 0, next).ok) return back(res, s, 'error');
      deps.outbox.add({
        type: current === undefined ? 'account.connected' : 'account.reconnected',
        account: accountId,
        owner: s.owner,
        integration: s.integration,
        status: 'active',
      });
      if (integ.picker === undefined) return back(res, s, 'success', accountId);
      // P6.9 D5: the person now picks files. The browser gets a new cookie and the session a new lease of time.
      s.pick = { account: accountId, token: tokens.access_token };
      s.expires = Date.now() + SESSION_MS;
      res.writeHead(302, { Location: `/connect/pick/${s.sid}`, 'Cache-Control': 'no-store', 'Set-Cookie': bind(s) });
      return res.end();
    } catch (e) {
      deps.log({ event: 'connect', outcome: 'error', message: e instanceof Error ? e.message : String(e) });
      return back(res, s, 'error');
    }
  };

  // GET and POST /connect/pick/:sid (P6.9 D5). Only the browser that consented, while its session is picking, may use them.
  const pick = async (req: IncomingMessage, res: ServerResponse, sid: string) => {
    const s = sessions.get(sha(sid));
    const integ = s === undefined ? undefined : deps.integrations[s.integration];
    const key = pickerKeys.get(s?.integration ?? '');
    const view = integ === undefined ? undefined : findProvider(integ.provider)?.picker; // the provider's Picker page, if it has one
    if (s?.pick === undefined || integ?.picker === undefined || view === undefined || key === undefined || !bound(req, s) || Date.now() > s.expires) {
      return page(res, 400, GENERIC);
    }

    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(view.page({ token: s.pick.token, key, appId: integ.picker.app_id }));
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });

    const text = await readBody(req, PICK_BODY_MAX);
    if (text === undefined) return send(res, 413, { error: 'body_too_large' });
    const parsed = pickBody.safeParse(safeJson(text));
    if (!parsed.success) return send(res, 400, { error: 'invalid_request', message: z.prettifyError(parsed.error) });
    const chosen = openVault(deps.stateDir, deps.env).select(s.pick.account, parsed.data.ids);
    if (!chosen.ok) return send(res, chosen.reason === 'full' ? 400 : 404, { error: chosen.reason === 'full' ? 'selection_too_large' : 'not_found' });

    const account = s.pick.account;
    s.pick = undefined; // the token is dropped with the step
    return send(res, 200, { to: returnUrl(s, 'success', account) }, { 'Set-Cookie': endCookie });
  };

  // The server API (P6.8 D2). Every route needs a server key; accounts are read only for the owner who asks.
  const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    const owner = url.searchParams.get('owner');
    const vault = openVault(deps.stateDir, deps.env);

    if (req.method === 'POST' && url.pathname === '/v1/connect/sessions') {
      const text = await readBody(req);
      if (text === undefined) return send(res, 413, { error: 'body_too_large' });
      const parsed = sessionBody.safeParse(safeJson(text));
      if (!parsed.success) return send(res, 400, { error: 'invalid_request', message: z.prettifyError(parsed.error) });
      const b = parsed.data;
      if (deps.integrations[b.integration] === undefined) return send(res, 400, { error: 'unknown_integration' });
      if (!origins.has(new URL(b.return_to).origin)) return send(res, 400, { error: 'return_to_not_allowed' });
      if (b.account_id !== undefined) {
        const a = vault.read(b.account_id);
        if (a === undefined || a.owner !== b.owner || a.integration !== b.integration) return send(res, 404, { error: 'not_found' });
      }
      const sid = randomBytes(32).toString('base64url');
      const expires = Date.now() + SESSION_MS;
      for (const [k, v] of sessions) if (v.expires < Date.now()) sessions.delete(k);
      sessions.set(sha(sid), { sid, integration: b.integration, owner: b.owner, return_to: b.return_to, account_id: b.account_id, expires, started: false, used: false });
      return send(res, 201, { url: `${cfg.public_base_url}/connect/start/${sid}`, expires_at: new Date(expires).toISOString() });
    }

    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    if (url.pathname === '/v1/events') {
      return send(res, 200, { events: deps.outbox.list().filter((e) => owner === null || e.owner === owner) });
    }
    if (owner === null || owner === '') return send(res, 400, { error: 'owner_required' });

    const one = /^\/v1\/accounts\/([^/]+)$/.exec(url.pathname);
    if (one?.[1] !== undefined) {
      const a = vault.read(decodeURIComponent(one[1]));
      if (a === undefined || a.owner !== owner) return send(res, 404, { error: 'not_found' });
      return send(res, 200, accountOut(a));
    }
    if (url.pathname === '/v1/accounts') {
      const integration = url.searchParams.get('integration');
      const status = url.searchParams.get('status');
      const found = vault
        .readAll()
        .filter((a) => a.owner === owner && (integration === null || a.integration === integration) && (status === null || a.status === status));
      return send(res, 200, { accounts: found.map(accountOut) });
    }
    return send(res, 404, { error: 'not_found' });
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://orbit.invalid');
    const startSid = /^\/connect\/start\/([A-Za-z0-9_-]+)$/.exec(url.pathname)?.[1];
    if (req.method === 'GET' && startSid !== undefined) return start(res, startSid);
    const pickSid = /^\/connect\/pick\/([A-Za-z0-9_-]+)$/.exec(url.pathname)?.[1];
    if (pickSid !== undefined) return pick(req, res, pickSid);
    if (req.method === 'GET' && url.pathname === '/connect/callback') return callback(req, res, url);
    if (url.pathname.startsWith('/v1/')) return api(req, res, url);
    return page(res, 404, 'Not found.');
  };

  const server = createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      deps.log({ event: 'failed', where: 'connect', error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) send(res, 500, { error: 'internal' });
    });
  });
  await new Promise<void>((ok) => server.listen(cfg.port, cfg.bind, ok));
  const { port } = server.address() as AddressInfo;

  // The sender: a failed delivery stays in the outbox and is tried again (P6.8 D7).
  const halt = new AbortController();
  const stop = AbortSignal.any([deps.stop, halt.signal]);
  const sender = (async () => {
    while (!stop.aborted) {
      for (const row of deps.outbox.pending()) {
        const body = JSON.stringify(row.event);
        const signature = createHmac('sha256', eventKey).update(body).digest('hex');
        const reply = await (deps.fetch ?? fetch)(cfg.events_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Orbit-Event-Id': row.event.id, 'Orbit-Signature': `sha256=${signature}` },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        if (reply?.ok) row.delivered = true;
        else deps.log({ event: 'warning', message: `event ${row.event.id} (${row.event.type}) was not delivered; it stays queued` });
      }
      await delay(deps.sendEveryMs ?? SEND_EVERY_MS, undefined, { signal: stop }).catch(() => undefined);
    }
  })();

  return {
    port,
    async close() {
      halt.abort();
      await sender;
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}

// What a host may read about an account (P6.8 D2): never a token, a fingerprint or a provider version.
const accountOut = (a: Public) => ({
  id: a.id,
  integration: a.integration,
  owner: a.owner,
  subject: { label: a.subject.label },
  scopes: a.scopes,
  selected: a.selection?.length ?? 0, // how many files the person picked; never which (P6.9)
  status: a.status,
  reason: a.reason,
  connected_at: new Date(a.connected_at).toISOString(),
  refreshed_at: new Date(a.refreshed_at).toISOString(),
});
