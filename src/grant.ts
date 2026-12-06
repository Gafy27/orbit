import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Credential } from './auth.ts';
import type { Env } from './config.ts';
import { OrbitError } from './error.ts';
import { httpClient, type HttpClient } from './http.ts';
import { adapters, call, type Client, type Grant, type Integration, type ProviderKind, type Subject, type Tokens } from './providers.ts';
import { openVault, type Account, type AccountView, type Fields, type Vault, type Written } from './vault.ts';

// P6.6. A person consents once; Orbit renews the access token without that person. The token provider hands out access
// tokens for an account id and never a refresh token. `orbit auth INTEGRATION` makes the single-operator account
// `local:INTEGRATION` (P6.7 D10). Hosted accounts come from the connect flow (P6.8), not from this file.

export type Log = (event: Record<string, unknown>) => void;

// P6.6 D5: renew this long before expiry. Not a setting.
const EXPIRY_MARGIN_MS = 5 * 60_000;
// P6.6 D5: an account that no job has refreshed for this long is refreshed by the daily check.
export const IDLE_MS = 24 * 60 * 60_000;
// P6.7 D8: the lease outlasts a token request and its retries.
const LEASE_MS = 3 * 60_000;
// P6.6 D6: a process that does not hold the lease waits this long, reads the account again, and gives up after LEASE_TRIES.
const LEASE_WAIT_MS = { min: 200, max: 600 };
const LEASE_TRIES = 60;
// P6.6 D5: a rotated refresh token that will not save is retried with this backoff cap.
const SAVE_BACKOFF_CAP_MS = 30_000;
const CONSENT_WAIT_MS = 5 * 60_000; // the time the operator has to finish the browser step

export interface GrantDeps {
  env: Env;
  stateDir: string;
  integrations: Record<string, Integration>;
  log?: Log;
  stop?: AbortSignal; // shutdown: a save still being retried gives up
  fetch?: typeof fetch;
  retry?: unknown;
  notify?: (change: Change) => void; // P6.8 D7: where a hosted account's status change goes
}

// What a status change tells the host (P6.8 D7). Only an account with an owner is a hosted one.
export interface Change {
  type: 'account.connected' | 'account.reconnected' | 'account.dead';
  account: string;
  owner?: string;
  integration: string;
  status: 'active' | 'dead';
  reason?: string;
}

export interface ConsentDeps extends GrantDeps {
  openUrl?: (url: string) => void; // the system browser; the URL is logged too, for a headless host
  waitMs?: number;
}

type Access = NonNullable<Account['access']>;

// ---- what a person does to fix an account (P6.6 D7) ------------------------------------------------------------------

// `local:` accounts are fixed on the operator's machine. Hosted accounts are reconnected through the host application.
export function reconnect(id: string): { text: string; command?: string } {
  if (id.startsWith('local:')) {
    const command = `orbit auth ${id.slice('local:'.length)}`;
    return { text: `Run: ${command}`, command };
  }
  return { text: 'Reconnect it through the host application.' };
}

const deadError = (a: Account): OrbitError => {
  const fix = reconnect(a.id);
  return new OrbitError('auth', `account ${a.id}: its grant is dead (${a.reason ?? 'unknown'}). ${fix.text}`, {
    details: { class: 'auth', account: a.id, ...(fix.command === undefined ? {} : { command: fix.command }) },
  });
};

const missingError = (id: string): OrbitError =>
  new OrbitError('config', `no connected account ${id}. ${reconnect(id).text}`, { details: { account: id } });

// ---- small helpers ---------------------------------------------------------------------------------------------------

const fresh = (a: Access): boolean => a.expires_at - Date.now() > EXPIRY_MARGIN_MS;
// A reply without expires_in is treated as already expiring, so the next use renews it (B-13: Notion's lifetime is unknown).
export const expiring = (t: Tokens): Access =>({ token: t.access_token, expires_at: Date.now() + (t.expires_in ?? 0) * 1000 });

const need = (env: Env, name: string): string => {
  const value = env[name];
  if (!value) throw new OrbitError('config', `environment variable ${name} is not set`);
  return value;
};
export const clientOf = (integ: Integration, env: Env): Client => ({
  id: need(env, integ.client_id_env),
  ...(integ.client_secret_env === undefined ? {} : { secret: need(env, integ.client_secret_env) }),
});

const sleep = (ms: number, stop?: AbortSignal) =>
  new Promise<void>((ok) => {
    const timer = setTimeout(ok, ms);
    stop?.addEventListener('abort', () => {
      clearTimeout(timer);
      ok();
    }, { once: true });
  });

const fieldsOf = (a: Account): Fields => {
  const { id: _id, version: _version, ...rest } = a;
  return rest;
};

const integrationOf = (a: Account, deps: GrantDeps): Integration => {
  const integ = deps.integrations[a.integration];
  if (integ === undefined) throw new OrbitError('config', `account ${a.id} names integration '${a.integration}', which is not in the config`);
  return integ;
};

// A stored account that may be used: not dead, not paused, present. Reads only; no provider call.
function usable(id: string, vault: Vault): Account {
  const a = vault.load(id);
  if (a === undefined) throw missingError(id);
  if (a.status === 'dead') throw deadError(a);
  if (a.status === 'disabled') throw new OrbitError('config', `account ${id} is paused`, { details: { account: id } });
  return a;
}

// ---- the token provider (P6.6 D1, D5, D6) -----------------------------------------------------------------------------

// One renewal in flight per account in this process: a caller that arrives during it waits for the same result. Across
// processes the vault lease does the same job (P6.6 D6, L2).
const gates = new Map<string, Promise<Access>>();

interface Mode {
  force?: boolean; // refresh even when the stored token is fresh (the daily check)
  sent?: string; // the access token a failed request used (a 401): a token renewed since then is used without a refresh
}

function access(id: string, deps: GrantDeps, mode: Mode): Promise<Access> {
  const key = `${deps.stateDir}\0${id}`;
  const running = gates.get(key);
  if (running) return running;
  const next = resolve(id, deps, mode).finally(() => gates.delete(key));
  gates.set(key, next);
  return next;
}

async function resolve(id: string, deps: GrantDeps, mode: Mode): Promise<Access> {
  const vault = openVault(deps.stateDir, deps.env);
  for (let tries = 1; ; tries++) {
    if (tries > LEASE_TRIES) throw new OrbitError('source', `account ${id}: another process kept renewing it; try again`);
    const cur = usable(id, vault);
    const have = cur.access;
    if (!mode.force && have !== undefined && fresh(have) && (mode.sent === undefined || have.token !== mode.sent)) return have;

    const holder = vault.lease(id, LEASE_MS);
    if (holder === undefined) {
      await sleep(LEASE_WAIT_MS.min + Math.random() * (LEASE_WAIT_MS.max - LEASE_WAIT_MS.min), deps.stop);
      continue;
    }
    let renewed: Access | undefined;
    try {
      const under = vault.load(id);
      // Saved since we read it (another process renewed it, or marked it): use what is stored now.
      if (under === undefined || under.version !== cur.version) continue;
      renewed = await refresh(under, vault, deps, holder);
    } finally {
      vault.release(id, holder);
    }
    if (renewed !== undefined) return renewed;
  }
}

// One refresh, made while the lease is held. Returns the new access token once it is saved, or undefined when another save
// got in first. A refused refresh marks the account dead, unless the stored version has moved on (P6.6 D7, L4).
async function refresh(rec: Account, vault: Vault, deps: GrantDeps, holder: string): Promise<Access | undefined> {
  const integ = integrationOf(rec, deps);
  const adapter = adapters[rec.provider];
  const http = httpClient({ label: `${rec.id} (${rec.provider})`, fetch: deps.fetch, retry: deps.retry });
  const req = adapter.tokenRequest(clientOf(integ, deps.env), { refresh_token: rec.refresh_token });
  const sent = await call(http, 'refresh', req.url, req.init, adapter.parse, adapter.refusal);

  if (!sent.ok) {
    const now = vault.load(rec.id);
    if (now === undefined || now.version !== rec.version) return undefined;
    const dead: Fields = { ...fieldsOf(rec), status: 'dead', reason: 'refused', access: undefined };
    if (!vault.write(rec.id, rec.version, dead).ok) return undefined;
    deps.log?.({ event: 'account', account: rec.id, integration: rec.integration, status: 'dead', reason: 'refused', detail: sent.reason });
    deps.notify?.({ type: 'account.dead', account: rec.id, owner: rec.owner, integration: rec.integration, status: 'dead', reason: 'refused' });
    throw deadError({ ...rec, ...dead, version: rec.version });
  }

  const access = expiring(sent.value);
  const rotated = sent.value.refresh_token !== undefined && sent.value.refresh_token !== rec.refresh_token;
  const next: Fields = {
    ...fieldsOf(rec),
    refresh_token: sent.value.refresh_token ?? rec.refresh_token,
    access,
    refreshed_at: Date.now(),
  };
  // P6.6 D5: a rotated refresh token is saved before its access token is used. If the save fails, the pair stays in memory
  // and the lease is kept while the save is retried, until it works or the process is told to stop.
  for (let attempt = 1; ; attempt++) {
    let written: Written;
    try {
      written = vault.write(rec.id, rec.version, next);
    } catch (e) {
      if (!rotated) throw e;
      if (deps.stop?.aborted) {
        throw new OrbitError('state', `shutdown while saving the rotated refresh token of ${rec.id}; that account may need a reconnect`, { cause: e });
      }
      deps.log?.({ event: 'warning', account: rec.id, message: `saving the rotated refresh token failed (attempt ${attempt}); retrying` });
      await sleep(Math.min(SAVE_BACKOFF_CAP_MS, 500 * 2 ** (attempt - 1)), deps.stop);
      vault.renew(rec.id, holder, LEASE_MS);
      continue;
    }
    return written.ok ? access : undefined;
  }
}

// The Credential a source or a destination uses (auth.ts): the header for each request, and a renewal after a 401 (P6.6 D5).
export function accountCredential(id: string, deps: GrantDeps): Credential {
  return {
    async headers() {
      return { Authorization: `Bearer ${(await access(id, deps, {})).token}` };
    },
    async recover(sent) {
      await access(id, deps, { sent: (sent.Authorization ?? '').replace(/^Bearer /, '') });
      return true;
    },
  };
}

// The daily check (P6.6 D5). Refreshes each active account that no job has refreshed for a day, so an idle account is not left
// to die of inactivity and a dead one is found before a job needs it. Failures are logged, never raised: serve keeps running.
export async function refreshIdle(deps: GrantDeps): Promise<void> {
  let accounts: AccountView[];
  try {
    accounts = openVault(deps.stateDir, deps.env).list();
  } catch (e) {
    deps.log?.({ event: 'warning', message: `daily account check skipped: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  for (const a of accounts) {
    if (a.status !== 'active' || Date.now() - a.refreshed_at < IDLE_MS) continue;
    try {
      await access(a.id, deps, { force: true });
    } catch (e) {
      if (e instanceof OrbitError && e.where === 'auth') continue; // dead: the account event was logged when it was marked
      deps.log?.({ event: 'warning', account: a.id, message: e instanceof Error ? e.message : String(e) });
    }
  }
}

// The lines `orbit check` and `orbit serve` print for the accounts the jobs name (P6.6 D7, D10). No token, no label.
export function accountReport(ids: string[], deps: GrantDeps): Record<string, unknown>[] {
  const vault = openVault(deps.stateDir, deps.env);
  const lines: Record<string, unknown>[] = [];
  for (const id of ids) {
    const a = vault.view(id);
    if (a === undefined) lines.push({ event: 'warning', account: id, message: `no connected account. ${reconnect(id).text}` });
    else {
      const { id: account, ...view } = a;
      lines.push({ event: 'account', account, ...view, ...(a.status === 'dead' ? { message: reconnect(id).text } : {}) });
    }
  }
  for (const file of vault.insecureFiles()) {
    lines.push({ event: 'warning', message: `${file} is readable by other users; set its mode to 600 (P6.7 D10)` });
  }
  return lines;
}

// The code exchange and the checks every consent makes, loopback or hosted (P6.6 D9, P6.8 D3): a refresh token must come back,
// the required scopes must be granted, and the provider must say who granted them. `fix` tells the person what to do next.
export const redeem = (integ: Integration, env: Env, http: HttpClient, grant: Grant, fix: string) =>
  exchangeCode(integ.provider, clientOf(integ, env), integ.scopes, http, grant, fix);

// The same checks for any client: the file mode (redeem) and the hosted connect (P8.5 D2) both call it.
export async function exchangeCode(
  provider: ProviderKind,
  client: Client,
  scopes: readonly string[],
  http: HttpClient,
  grant: Grant,
  fix: string,
): Promise<{ tokens: Tokens & { refresh_token: string }; subject: Subject }> {
  const adapter = adapters[provider];
  const req = adapter.tokenRequest(client, grant);
  const sent = await call(http, 'code exchange', req.url, req.init, adapter.parse, adapter.refusal);
  if (!sent.ok) throw new OrbitError('auth', `${provider} refused the authorization code (${sent.reason})`);
  const tokens = sent.value;
  const refresh_token = tokens.refresh_token;
  if (refresh_token === undefined) {
    throw new OrbitError('auth', `${provider} sent no refresh token. Remove Orbit's access in your ${provider} account settings and ${fix}`);
  }
  // P6.6 D9: with granular consent the provider may grant fewer scopes; a required one that is missing fails the connect.
  const granted = tokens.scope?.split(' ');
  const missing = scopes.filter((s) => granted !== undefined && !granted.includes(s));
  if (missing.length > 0) {
    throw new OrbitError('auth', `the grant lacks scope(s) ${missing.join(' ')}; nothing was stored. ${fix}`, { details: { reason: 'scope_missing' } });
  }
  const who = await adapter.subject(http, tokens, scopes);
  if (!who.ok) throw new OrbitError('auth', `could not read who granted access (${who.reason}); nothing was stored`);
  return { tokens: { ...tokens, refresh_token }, subject: who.value };
}

// ---- consent: `orbit auth INTEGRATION`, the loopback redirect (P6.6 D2) -----------------------------------------------

export async function consent(name: string, deps: ConsentDeps): Promise<string> {
  const integ = deps.integrations[name];
  if (integ === undefined) throw new OrbitError('config', `no integrations entry named '${name}'`);
  const adapter = adapters[integ.provider];
  const client = clientOf(integ, deps.env);
  const id = `local:${name}`;
  const vault = openVault(deps.stateDir, deps.env);
  const current = vault.load(id);
  const http = httpClient({ label: `${id} (${integ.provider})`, fetch: deps.fetch, retry: deps.retry });

  const verifier = adapter.pkce ? randomBytes(32).toString('base64url') : undefined; // RFC 7636
  const state = randomBytes(16).toString('base64url');
  const challenge = verifier === undefined ? undefined : createHash('sha256').update(verifier).digest('base64url');
  const { server, redirect, back } = await listenForRedirect();
  try {
    const url = adapter.authorize({ client, redirect, scopes: integ.scopes, state, challenge });
    deps.log?.({ event: 'auth_waiting', integration: name, url: url.href });
    deps.openUrl?.(url.href);

    const reply = await within(back, deps.waitMs ?? CONSENT_WAIT_MS);
    if (reply.error !== undefined) throw new OrbitError('auth', `consent was not given: ${reply.error}`);
    if (reply.state !== state || reply.code === undefined) {
      throw new OrbitError('auth', "the redirect did not carry this command's state and a code; nothing was stored");
    }

    const { tokens, subject } = await redeem(integ, deps.env, http, { code: reply.code, verifier, redirect }, `run orbit auth ${name} again and allow the scopes`);
    if (current !== undefined && current.subject.id !== subject.id) {
      // P6.8 D6: a reconnect that names another subject changes nothing: the account's jobs and cursors belong to the first.
      throw new OrbitError('auth', `this consent is for a different ${integ.provider} account than ${id}; nothing changed. Sign in with the account you connected first`, {
        details: { reason: 'subject_mismatch' },
      });
    }

    const now = Date.now();
    const next: Fields = {
      integration: name,
      provider: integ.provider,
      subject,
      scopes: integ.scopes,
      refresh_token: tokens.refresh_token,
      access: expiring(tokens),
      status: 'active',
      connected_at: current?.connected_at ?? now,
      refreshed_at: now,
    };
    if (!vault.write(id, current?.version ?? 0, next).ok) {
      throw new OrbitError('state', `${id} changed while you were consenting; run orbit auth ${name} again`);
    }
    deps.log?.({ event: 'auth_stored', account: id, subject: subject.label });
    deps.log?.({ event: 'account', account: id, integration: name, status: 'active', reason: current === undefined ? 'connected' : 'reconnected' });
    return subject.label;
  } finally {
    server.close();
  }
}

interface Redirect {
  code?: string;
  state?: string;
  error?: string;
}

// The redirect listener on 127.0.0.1 at an unused port. The first request to `/` is the redirect (RFC 8252 section 7.3).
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
