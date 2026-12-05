import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { connectSchema, Outbox, startConnect, type Event } from '../src/connect.ts';
import { integrationSchema } from '../src/providers.ts';

// P6.8: the hosted consent (start, callback), the server keys, the owner check, the one-time start, the replay refusal, a
// reconnect that keeps the account id and refuses another subject, and the signed events. The provider is Google, faked.

const realFetch = globalThis.fetch;
const DRIVE = 'https://www.googleapis.com/auth/drive.readonly';
const TOKEN = 'https://oauth2.googleapis.com/token';
const ABOUT = 'https://www.googleapis.com/drive/v3/about';
const EVENTS = 'https://host.example/orbit/events';
const OWNER = 'org_42:user_7';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('the hosted connect flow (P6.8)', () => {
  const env = {
    GID: 'gid',
    GSEC: 'gsec',
    ORBIT_SERVER_KEY: 'server-key-1',
    ORBIT_EVENTS_KEY: 'events-key',
    ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: randomBytes(32).toString('base64') }]),
  };
  const integrations = { drive: integrationSchema.parse({ provider: 'google', client_id_env: 'GID', client_secret_env: 'GSEC', scopes: [DRIVE] }) };
  const stop = new AbortController();
  const outbox = new Outbox();
  const delivered: { body: string; signature: string | null }[] = [];
  const logs: Record<string, unknown>[] = [];
  let who = 'perm-1'; // the provider subject of the person who consents
  let lastVerifier = '';
  let stateDir = '';
  let listener: Awaited<ReturnType<typeof startConnect>>;
  let base = '';

  // The provider and the host's events endpoint. Anything else goes to the real network stack, which is the local server.
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === TOKEN) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('code') === 'code-bad') return json({ error: 'invalid_grant', error_description: 'the code was used' }, 400);
      lastVerifier = form.get('code_verifier') ?? '';
      return json({ access_token: `at-${randomBytes(4).toString('hex')}`, expires_in: 3600, refresh_token: 'rt-secret-123', scope: DRIVE });
    }
    if (url.startsWith(ABOUT)) return json({ user: { emailAddress: 'me@example.com', permissionId: who } });
    if (url === EVENTS) {
      delivered.push({ body: String(init?.body), signature: new Headers(init?.headers).get('Orbit-Signature') });
      return new Response(null, { status: 204 });
    }
    return realFetch(input, init);
  };

  before(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'orbit-connect-'));
    const cfg = connectSchema.parse({
      port: 0,
      public_base_url: 'http://127.0.0.1',
      return_origins: ['https://host.example'],
      events_url: EVENTS,
      events_key_env: 'ORBIT_EVENTS_KEY',
      server_keys_env: ['ORBIT_SERVER_KEY'],
    });
    listener = await startConnect(cfg, {
      env,
      stateDir,
      integrations,
      outbox,
      log: (e) => logs.push(e),
      stop: stop.signal,
      fetch: fake,
      sendEveryMs: 20,
    });
    base = `http://127.0.0.1:${listener.port}`;
  });
  after(async () => {
    stop.abort();
    await listener.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const api = (path: string, init: RequestInit = {}, key = env.ORBIT_SERVER_KEY) =>
    fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } });

  // The host's backend asks for a session; the browser then visits the start URL it was given.
  async function session(body: Record<string, unknown>): Promise<string> {
    const r = await api('/v1/connect/sessions', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(r.status, 201);
    return new URL(((await r.json()) as { url: string }).url).pathname;
  }
  // The browser's start: a cookie for this browser, and the provider's authorize URL with state and challenge.
  async function begin(path: string) {
    const r = await fetch(`${base}${path}`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    const cookie = (r.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';
    const authorize = new URL(r.headers.get('location') ?? '');
    return { cookie, state: authorize.searchParams.get('state') ?? '', challenge: authorize.searchParams.get('code_challenge') ?? '' };
  }
  const callback = (qs: Record<string, string>, cookie?: string) =>
    fetch(`${base}/connect/callback?${new URLSearchParams(qs)}`, { redirect: 'manual', headers: cookie === undefined ? {} : { Cookie: cookie } });
  const outcomeOf = (r: Response) => new URL(r.headers.get('location') ?? '').searchParams;

  let first = '';

  it('refuses a call without a server key, and a return address the operator did not allow', async () => {
    const body = { integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected' };
    assert.equal((await api('/v1/connect/sessions', { method: 'POST', body: JSON.stringify(body) }, 'wrong')).status, 401);
    const evil = await api('/v1/connect/sessions', { method: 'POST', body: JSON.stringify({ ...body, return_to: 'https://evil.example/x' }) });
    assert.equal(evil.status, 400);
    assert.equal(((await evil.json()) as { error: string }).error, 'return_to_not_allowed');
  });

  it('a consent: start with PKCE and a cookie, then a callback that returns the account id to the allowed origin', async () => {
    const path = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected' });
    const b = await begin(path);
    assert.equal((await fetch(`${base}${path}`, { redirect: 'manual' })).status, 400, 'a start URL is used once');

    const r = await callback({ code: 'code-ok', state: b.state }, b.cookie);
    assert.equal(r.status, 302);
    const out = outcomeOf(r);
    assert.equal(out.get('outcome'), 'success');
    assert.equal(new URL(r.headers.get('location') ?? '').origin, 'https://host.example');
    first = out.get('account') ?? '';
    assert.match(first, /^acct_/);
    assert.equal(createHash('sha256').update(lastVerifier).digest('base64url'), b.challenge, 'the PKCE verifier matches the challenge');
  });

  it('a replayed callback, and one without the browser cookie, are refused with the same page', async () => {
    const path = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected' });
    const b = await begin(path);
    const replay = await callback({ code: 'code-ok', state: b.state }, b.cookie);
    assert.equal(replay.status, 302, 'the first use completes');
    assert.equal((await callback({ code: 'code-ok', state: b.state }, b.cookie)).status, 400, 'a second use finds nothing');

    const other = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected' });
    const c = await begin(other);
    assert.equal((await callback({ code: 'code-ok', state: c.state })).status, 400, 'no cookie, no account');
  });

  it('reads the account for its owner only, and the reply carries no token', async () => {
    const r = await api(`/v1/accounts/${first}?owner=${encodeURIComponent(OWNER)}`);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.doesNotMatch(text, /rt-secret-123|refresh_token|at-/);
    const account = JSON.parse(text) as { status: string; subject: { label: string }; owner: string };
    assert.equal(account.status, 'active');
    assert.equal(account.subject.label, 'me@example.com');
    assert.equal(account.owner, OWNER);

    assert.equal((await api(`/v1/accounts/${first}?owner=org_other`)).status, 404, 'another owner gets no account');
    assert.equal((await api(`/v1/accounts/${first}`)).status, 400, 'the owner is required');
    const list = (await (await api(`/v1/accounts?owner=${encodeURIComponent(OWNER)}`)).json()) as { accounts: unknown[] };
    assert.equal(list.accounts.length, 1);
  });

  it('the event is delivered once, signed with the events key, and the host can read it back', async () => {
    const deadline = Date.now() + 3_000;
    while (delivered.length === 0 && Date.now() < deadline) await new Promise((ok) => setTimeout(ok, 10));
    const first_event = delivered[0];
    assert.ok(first_event, 'the event reached the host');
    assert.equal(first_event.signature, `sha256=${createHmac('sha256', env.ORBIT_EVENTS_KEY).update(first_event.body).digest('hex')}`);
    const event = JSON.parse(first_event.body) as Event;
    assert.equal(event.type, 'account.connected');
    assert.equal(event.account, first);

    const read = (await (await api(`/v1/events?owner=${encodeURIComponent(OWNER)}`)).json()) as { events: Event[] };
    assert.ok(read.events.some((e) => e.type === 'account.connected' && e.account === first));
  });

  it('a reconnect keeps the account id, and a different provider subject is refused and changes nothing', async () => {
    const reconnects = () => outbox.list().filter((e) => e.type === 'account.reconnected').length;
    const before = reconnects();
    const same = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected', account_id: first });
    const b = await begin(same);
    const ok = outcomeOf(await callback({ code: 'code-ok', state: b.state }, b.cookie));
    assert.equal(ok.get('outcome'), 'success');
    assert.equal(ok.get('account'), first, 'the id is the same');

    who = 'perm-2';
    const other = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected', account_id: first });
    const c = await begin(other);
    const refused = outcomeOf(await callback({ code: 'code-ok', state: c.state }, c.cookie));
    who = 'perm-1';
    assert.equal(refused.get('outcome'), 'error');
    assert.equal(refused.get('account'), null);
    assert.ok(logs.some((l) => l.reason === 'subject_mismatch'));
    assert.equal(reconnects(), before + 1, 'one reconnect event: the refused one emits none');
  });

  it('a provider refusal of the code is an error outcome with no provider text in the page', async () => {
    const path = await session({ integration: 'drive', owner: OWNER, return_to: 'https://host.example/connected' });
    const b = await begin(path);
    const r = outcomeOf(await callback({ code: 'code-bad', state: b.state }, b.cookie));
    assert.equal(r.get('outcome'), 'error');
    assert.equal(r.get('error_description'), null);
  });
});

describe('the connect block of the config (P6.8 D1)', () => {
  const good = {
    port: 8787,
    public_base_url: 'https://orbit.example.com/',
    return_origins: ['https://host.example/some/path'],
    events_url: EVENTS,
    events_key_env: 'ORBIT_EVENTS_KEY',
    server_keys_env: ['ORBIT_SERVER_KEY'],
  };

  it('takes a https base URL, trims its slash, and keeps only the origins of the return addresses', () => {
    const c = connectSchema.parse(good);
    assert.equal(c.public_base_url, 'https://orbit.example.com');
    assert.deepEqual(c.return_origins, ['https://host.example']);
    assert.equal(c.bind, '127.0.0.1');
  });

  it('refuses plain http outside loopback, more than two server keys, and an unknown key', () => {
    assert.equal(connectSchema.safeParse({ ...good, public_base_url: 'http://orbit.example.com' }).success, false);
    assert.equal(connectSchema.safeParse({ ...good, public_base_url: 'http://127.0.0.1:8787' }).success, true);
    assert.equal(connectSchema.safeParse({ ...good, server_keys_env: ['A', 'B', 'C'] }).success, false);
    assert.equal(connectSchema.safeParse({ ...good, secret: 'inline' }).success, false);
  });
});
