import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { loadConfig } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import { accountCredential, accountReport, consent, refreshIdle, type GrantDeps } from '../src/grant.ts';
import type { Ctx } from '../src/jobs.ts';
import { integrationSchema, type Integration } from '../src/providers.ts';
import { serve, type Clock } from '../src/serve.ts';
import { openVault } from '../src/vault.ts';

// P6.6 and P6.7 D10: the consent (loopback, PKCE where accepted), the sealed account file, the token provider (single flight in
// a process and across processes through the lease, versioned saves, dead grants by version) and the daily check.
// The fake providers check the PKCE verifier, the Basic credentials of Notion, and refuse a refresh token the provider has rotated away.

const realFetch = globalThis.fetch;
const DRIVE = 'https://www.googleapis.com/auth/drive.readonly';
const s256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');
const fastRetry = { base_ms: 0, cap_ms: 0 };
const DAY = 24 * 60 * 60_000;
const ID = 'local:drive';
const NID = 'local:notes';

const integrations: Record<string, Integration> = {
  drive: integrationSchema.parse({ provider: 'google', client_id_env: 'GID', client_secret_env: 'GSEC', scopes: [DRIVE] }),
  notes: integrationSchema.parse({ provider: 'notion', client_id_env: 'NID', client_secret_env: 'NSEC', scopes: [] }),
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// One fake of both providers. Google's refresh token is REFRESH; Notion rotates its refresh token on every refresh.
function harness() {
  const p = {
    challenge: '', // the PKCE challenge the authorize URL carried
    authorizeUrl: '',
    refresh: 'g-refresh-1', // the Google refresh token it accepts
    revoked: false, // refuse every refresh
    scope: DRIVE as string | undefined, // the scope the grant reports (undefined: the reply names none)
    permission: 'perm-1', // the Google account the consent is for
    notionRefresh: 'n-refresh-1', // the Notion refresh token it accepts; each refresh replaces it
    notionRevoked: false,
    beforeRefresh: undefined as (() => void) | undefined, // runs inside a refresh, before it is answered
    calls: [] as string[], // "google:<grant>" or "notion:<grant>", one per token request
    authHeaders: [] as string[], // the Authorization header of each Notion token request
    issued: 0,
    wrongState: false,
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(url, init);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init?.body));
      const grant = form.get('grant_type') ?? '';
      p.calls.push(`google:${grant}`);
      if (grant === 'authorization_code') {
        if (s256(form.get('code_verifier') ?? '') !== p.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
        return json({ access_token: `g-access-${++p.issued}`, expires_in: 3600, refresh_token: p.refresh, ...(p.scope ? { scope: p.scope } : {}) });
      }
      p.beforeRefresh?.();
      if (p.revoked || form.get('refresh_token') !== p.refresh) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      return json({ access_token: `g-access-${++p.issued}`, expires_in: 3600, ...(p.scope ? { scope: p.scope } : {}) });
    }
    if (url === 'https://api.notion.com/v1/oauth/token') {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      const auth = (init?.headers as Record<string, string>).Authorization ?? '';
      p.authHeaders.push(auth);
      p.calls.push(`notion:${body.grant_type}`);
      if (body.grant_type === 'authorization_code') {
        p.notionRefresh = 'n-refresh-1';
        return json({ access_token: `n-access-${++p.issued}`, refresh_token: p.notionRefresh, workspace_id: 'ws-1', workspace_name: 'Ana Workspace' });
      }
      if (p.notionRevoked || body.refresh_token !== p.notionRefresh) return json({ object: 'error', status: 400, code: 'invalid_grant', message: 'refused' }, 400);
      p.notionRefresh = `n-refresh-${p.calls.length + 1}`; // rotated: the old one stops working
      return json({ access_token: `n-access-${++p.issued}`, refresh_token: p.notionRefresh });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/about')) {
      return json({ user: { emailAddress: 'person@example.test', permissionId: p.permission } });
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof globalThis.fetch;
  const browse = (u: string) => {
    const q = new URL(u).searchParams;
    p.authorizeUrl = u;
    p.challenge = q.get('code_challenge') ?? '';
    const state = p.wrongState ? 'not-the-state' : q.get('state');
    void realFetch(`${q.get('redirect_uri')}?code=code-1&state=${state}`).then((r) => r.text()).catch(() => {});
  };
  return { p, fetch, browse };
}

let logs: Record<string, unknown>[] = [];
const log = (e: Record<string, unknown>) => logs.push(e);
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-grant-'));
const ringOf = (...keys: [kid: string, key: string][]) => JSON.stringify(keys.map(([kid, key]) => ({ kid, key })));
const envWith = (extra: Record<string, string | undefined> = {}) => ({
  ORBIT_TOKEN_KEYS: ringOf(['k1', randomBytes(32).toString('base64')]),
  GID: 'client-id',
  GSEC: 'client-secret',
  NID: 'notion-client',
  NSEC: 'notion-secret',
  ...extra,
});
type Env = Record<string, string | undefined>;
const depsOf = (stateDir: string, env: Env, h: ReturnType<typeof harness>): GrantDeps => ({
  env,
  stateDir,
  integrations,
  log,
  fetch: h.fetch,
  retry: fastRetry,
});
const consentTo = (name: string, stateDir: string, env: Env, h: ReturnType<typeof harness>) =>
  consent(name, { ...depsOf(stateDir, env, h), openUrl: h.browse, waitMs: 5_000 });
const fail = (where: string) => (e: unknown) => e instanceof OrbitError && e.where === where;

describe('orbit auth: the loopback consent stores one sealed account (P6.6 D2, P6.7 D10)', () => {
  it('a Google consent asks for offline access with PKCE, stores the account at mode 600, and seals the refresh token and the label', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    logs = [];
    assert.equal(await consentTo('drive', stateDir, env, h), 'person@example.test');

    const q = new URL(h.p.authorizeUrl).searchParams;
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('scope'), DRIVE);
    assert.match(q.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/$/);

    const file = join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('g-refresh-1'), false, 'the refresh token is sealed');
    assert.equal(text.includes('person@example.test'), false, 'the label is sealed too');

    const printed = JSON.stringify(logs);
    assert.equal(printed.includes('g-refresh-1'), false);
    assert.equal(printed.includes('g-access-1'), false, 'no access token is logged');
    assert.ok(logs.some((e) => e.event === 'auth_stored' && e.account === ID && e.subject === 'person@example.test'));
    assert.ok(logs.some((e) => e.event === 'account' && e.account === ID && e.status === 'active' && e.reason === 'connected'));
  });

  it('a Notion consent sends no PKCE, names the workspace as the subject, and authenticates the token request with a Basic header', async () => {
    const stateDir = dir();
    const h = harness();
    assert.equal(await consentTo('notes', stateDir, envWith(), h), 'Ana Workspace');
    const q = new URL(h.p.authorizeUrl).searchParams;
    assert.equal(q.get('code_challenge'), null, 'B-11: no PKCE for Notion');
    assert.equal(q.get('owner'), 'user');
    assert.match(h.p.authHeaders[0] ?? '', /^Basic /);
    const text = readFileSync(join(stateDir, 'accounts', `${encodeURIComponent(NID)}.json`), 'utf8');
    assert.equal(text.includes('n-refresh-1'), false, 'the Notion refresh token is sealed');
  });

  it('refuses a redirect whose state does not match, and stores nothing', async () => {
    const stateDir = dir();
    const h = harness();
    h.p.wrongState = true;
    await assert.rejects(consentTo('drive', stateDir, envWith(), h), fail('auth'));
    assert.throws(() => readFileSync(join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`)), { code: 'ENOENT' });
  });

  it('fails clearly when Google sends no refresh token, and stores nothing', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    // The fake always sends one; a reply without it is what B-10 guards against, so this run uses a fetch that drops it.
    const noRefresh = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await h.fetch(input, init);
      if (!String(input).startsWith('https://oauth2.googleapis.com/token')) return r;
      const body = (await r.json()) as Record<string, unknown>;
      delete body.refresh_token;
      return json(body);
    }) as typeof fetch;
    await assert.rejects(
      consent('drive', { ...depsOf(stateDir, env, { ...h, fetch: noRefresh }), openUrl: h.browse, waitMs: 5_000 }),
      (e) => fail('auth')(e) && /no refresh token/.test((e as Error).message),
    );
    assert.throws(() => readFileSync(join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`)), { code: 'ENOENT' });
  });

  it('a grant that lacks a required scope fails the connect with scope_missing, and stores nothing (P6.6 D9)', async () => {
    const stateDir = dir();
    const h = harness();
    h.p.scope = 'https://www.googleapis.com/auth/drive.metadata.readonly';
    await assert.rejects(consentTo('drive', stateDir, envWith(), h), (e) => fail('auth')(e) && (e as OrbitError).details?.reason === 'scope_missing');
    assert.throws(() => readFileSync(join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`)), { code: 'ENOENT' });
  });

  it('a second consent for a different Google account changes nothing (P6.8 D6)', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const before = openVault(stateDir, env).load(ID)?.version;
    h.p.permission = 'perm-2';
    await assert.rejects(consentTo('drive', stateDir, env, h), (e) => fail('auth')(e) && (e as OrbitError).details?.reason === 'subject_mismatch');
    assert.equal(openVault(stateDir, env).load(ID)?.version, before);
  });
});

describe('the token provider gives access tokens and renews them (P6.6 D1, D5, D6)', () => {
  it('a fresh stored token is reused, and a 401 for an older token does not ask the endpoint again', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const before = h.p.calls.length;

    const cred = accountCredential(ID, depsOf(stateDir, env, h));
    assert.deepEqual(await cred.headers(), { Authorization: 'Bearer g-access-1' });
    assert.equal(h.p.calls.length, before, 'no token request for a fresh token');
    assert.equal(await cred.recover({ Authorization: 'Bearer g-old' }), true);
    assert.equal(h.p.calls.length, before, 'the stored token differs from the rejected one: no refresh');
  });

  it('two jobs that need a renewal at once share one refresh (in-process single flight)', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const before = h.p.calls.length;
    const a = accountCredential(ID, depsOf(stateDir, env, h));
    const b = accountCredential(ID, depsOf(stateDir, env, h));
    await Promise.all([a.recover({ Authorization: 'Bearer g-access-1' }), b.recover({ Authorization: 'Bearer g-access-1' })]);
    assert.deepEqual(h.p.calls.slice(before), ['google:refresh_token']);
  });

  it('a renewal made by another process while this one waits is used, with no refresh of its own (cross-process lease, P6.6 D6)', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const vault = openVault(stateDir, env);
    const before = h.p.calls.length;

    // The stored token is due for renewal, and another process holds the refresh lease.
    const due = vault.load(ID);
    assert.ok(due);
    const { id: _id, version: v0, ...dueFields } = due;
    vault.write(ID, v0, { ...dueFields, access: { token: 'expired', expires_at: 0 } });
    const other = vault.lease(ID, 60_000);
    assert.ok(other);
    const waiting = accountCredential(ID, depsOf(stateDir, env, h)).headers();
    await new Promise((ok) => setTimeout(ok, 50));
    const rec = vault.load(ID);
    assert.ok(rec);
    const { id: _other, version, ...fields } = rec;
    assert.equal(vault.write(ID, version, { ...fields, access: { token: 'other-process', expires_at: Date.now() + 3_600_000 }, refreshed_at: Date.now() }).ok, true);
    vault.release(ID, other);

    assert.deepEqual(await waiting, { Authorization: 'Bearer other-process' });
    assert.equal(h.p.calls.length, before, 'the waiting process did not refresh');
  });

  it('a refused refresh marks the account dead, names the command, is not sent again, and a new consent clears it', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    h.p.revoked = true;
    const cred = accountCredential(ID, depsOf(stateDir, env, h));

    await assert.rejects(cred.recover({ Authorization: 'Bearer g-access-1' }), (e) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'auth');
      assert.match(e.message, /Run: orbit auth drive/);
      assert.equal(e.details?.account, ID);
      return true;
    });
    assert.equal(openVault(stateDir, env).view(ID)?.status, 'dead');
    assert.ok(logs.some((e) => e.event === 'account' && e.status === 'dead' && e.reason === 'refused'));
    const asked = h.p.calls.length;
    await assert.rejects(cred.headers(), fail('auth'));
    assert.equal(h.p.calls.length, asked, 'a dead account is not sent to the endpoint again');

    h.p.revoked = false;
    await consentTo('drive', stateDir, env, h);
    assert.deepEqual(await cred.headers(), { Authorization: `Bearer g-access-${h.p.issued}` }, 'the reconnect restores the account');
  });

  it('a refusal for a version that has since been superseded does not kill the account: the newer tokens are used (P6.6 L4)', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const vault = openVault(stateDir, env);
    h.p.revoked = true;
    h.p.beforeRefresh = () => {
      // Another process saved a fresh token while this refresh was in flight, then the old refresh token was refused.
      const rec = vault.load(ID);
      assert.ok(rec);
      const { id: _id, version, ...fields } = rec;
      vault.write(ID, version, { ...fields, access: { token: 'superseder', expires_at: Date.now() + 3_600_000 }, refreshed_at: Date.now() });
      h.p.beforeRefresh = undefined;
    };
    const cred = accountCredential(ID, depsOf(stateDir, env, h));
    assert.deepEqual(await cred.recover({ Authorization: 'Bearer g-access-1' }), true);
    assert.equal(vault.view(ID)?.status, 'active', 'not dead');
    assert.deepEqual(await cred.headers(), { Authorization: 'Bearer superseder' });
  });

  it('Notion rotates its refresh token: each renewal sends the latest one, and a refused one kills the account by its error code', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('notes', stateDir, env, h);
    const cred = accountCredential(NID, depsOf(stateDir, env, h));

    await cred.headers(); // Notion's reply names no lifetime, so every use renews it (B-13)
    await cred.headers();
    assert.equal(h.p.calls.filter((c) => c === 'notion:refresh_token').length, 2);
    assert.equal(openVault(stateDir, env).load(NID)?.refresh_token, h.p.notionRefresh, 'the stored token is the rotated one');

    h.p.notionRevoked = true;
    await assert.rejects(cred.headers(), (e) => fail('auth')(e) && /Reconnect|Run: orbit auth notes/.test((e as Error).message));
    assert.equal(openVault(stateDir, env).view(NID)?.status, 'dead');
  });
});

describe('the daily check refreshes idle accounts and never raises (P6.6 D5)', () => {
  it('refreshes an account no job has refreshed for a day, and leaves a fresh one alone', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    await consentTo('notes', stateDir, env, h);
    const vault = openVault(stateDir, env);
    const rec = vault.load(ID);
    assert.ok(rec);
    const { id: _id, version, ...fields } = rec;
    vault.write(ID, version, { ...fields, refreshed_at: Date.now() - 2 * DAY });
    h.p.notionRevoked = true;
    logs = [];

    await refreshIdle(depsOf(stateDir, env, h));
    assert.ok(h.p.calls.includes('google:refresh_token'), 'the idle Google account was refreshed');
    assert.equal(h.p.calls.filter((c) => c === 'notion:refresh_token').length, 0, 'the fresh Notion account was not');
    assert.equal(vault.view(ID)?.status, 'active');
  });

  it('an account file that will not open is logged, and the check still returns', async () => {
    const stateDir = dir();
    const h = harness();
    await consentTo('drive', stateDir, envWith(), h);
    await refreshIdle(depsOf(stateDir, { ...envWith(), ORBIT_TOKEN_KEYS: undefined }, h)); // no key: logged, not thrown
    assert.ok(logs.some((e) => e.event === 'warning'));
  });
});

describe('an account the vault cannot give (P6.7 D10)', () => {
  it('a job that names no account says to run orbit auth; a key that does not open the file is a config error', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await assert.rejects(accountCredential(ID, depsOf(stateDir, env, h)).headers(), (e) => fail('config')(e) && /orbit auth drive/.test((e as Error).message));

    await consentTo('drive', stateDir, env, h);
    const wrong = accountCredential(ID, depsOf(stateDir, envWith(), h));
    await assert.rejects(wrong.headers(), fail('config'));
  });

  it('a retired key still opens an account, and the next save seals it under the active key (P6.7 D7)', async () => {
    const stateDir = dir();
    const h = harness();
    const old = randomBytes(32).toString('base64');
    const env = { ...envWith(), ORBIT_TOKEN_KEYS: ringOf(['k1', old]) };
    await consentTo('drive', stateDir, env, h);

    const rotated = { ...env, ORBIT_TOKEN_KEYS: ringOf(['k2', randomBytes(32).toString('base64')], ['k1', old]) };
    assert.deepEqual(await accountCredential(ID, depsOf(stateDir, rotated, h)).headers(), { Authorization: 'Bearer g-access-1' });
    const vault = openVault(stateDir, rotated);
    const rec = vault.load(ID);
    assert.ok(rec);
    const { id: _id, version, ...fields } = rec;
    assert.equal(vault.write(ID, version, fields).ok, true);
    const file = join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).kid, 'k2');
  });

  it('a key id the ring does not hold is a config error, and the account is not marked dead', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const other = { ...env, ORBIT_TOKEN_KEYS: ringOf(['k9', randomBytes(32).toString('base64')]) };
    await assert.rejects(accountCredential(ID, depsOf(stateDir, other, h)).headers(), fail('config'));
    assert.equal(openVault(stateDir, env).view(ID)?.status, 'active', 'the grant is fine; only the key is missing');
  });

  it('a malformed key is refused by its variable name, and its value is never echoed', async () => {
    const stateDir = dir();
    const h = harness();
    await consentTo('drive', stateDir, envWith(), h);
    const short = 'c2hvcnQ='; // "short": not 32 bytes
    assert.throws(
      () => openVault(stateDir, { ORBIT_TOKEN_KEYS: ringOf(['k1', short]) }).load(ID),
      (e) => fail('config')(e) && /ORBIT_TOKEN_KEYS/.test((e as Error).message) && !(e as Error).message.includes(short),
    );
  });

  it('an account file moved under another id does not open (the id is bound as associated data)', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const accounts = join(stateDir, 'accounts');
    renameSync(join(accounts, `${encodeURIComponent(ID)}.json`), join(accounts, `${encodeURIComponent('local:moved')}.json`));
    assert.throws(() => openVault(stateDir, env).load('local:moved'), fail('config'));
  });

  it('reports a file other users can read, by name and never by content', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const file = join(stateDir, 'accounts', `${encodeURIComponent(ID)}.json`);
    chmodSync(file, 0o644);
    assert.deepEqual(openVault(stateDir, env).insecureFiles(), [`${encodeURIComponent(ID)}.json`]);
  });

  it('an empty state dir lists no accounts and needs no key', () => {
    const stateDir = dir();
    assert.deepEqual(openVault(stateDir, {}).list(), []);
    mkdirSync(join(stateDir, 'accounts'));
    assert.deepEqual(readdirSync(join(stateDir, 'accounts')), []);
  });
});

describe('orbit auth INTEGRATION on the command line (P6.6 D2, P6.7 D2)', () => {
  const writeConfig = (stateDir: string) => {
    const path = join(stateDir, 'orbit.config.yaml');
    writeFileSync(
      path,
      [
        'integrations:',
        '  drive:',
        '    provider: google',
        '    client_id_env: GID',
        '    client_secret_env: GSEC',
        '    scopes: [https://www.googleapis.com/auth/drive.readonly]',
        'jobs:',
        '  - name: j',
        '    source: { type: postgres, dsn_env: DSN, table: public.t, key: [id] }',
        '    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: o, table: t }',
        '',
      ].join('\n'),
    );
    return path;
  };

  it('stores the local account for a configured integration and exits 0', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith({ ORBIT_CONFIG: writeConfig(stateDir), ORBIT_STATE_DIR: stateDir });
    logs = [];
    assert.equal(await main(['auth', 'drive'], { env, log, fetch: h.fetch, retry: fastRetry, openUrl: h.browse }), 0);
    assert.ok(logs.some((e) => e.event === 'auth_stored'));
  });

  it('an unknown integration is a config error that lists the configured ones', async () => {
    const stateDir = dir();
    const env = envWith({ ORBIT_CONFIG: writeConfig(stateDir), ORBIT_STATE_DIR: stateDir });
    logs = [];
    assert.equal(await main(['auth', 'nope'], { env, log }), 2);
    const failed = logs.find((e) => e.event === 'failed');
    assert.equal(failed?.where, 'config');
    assert.match(String(failed?.error), /one of: drive/);
  });
});

describe('the status lines `orbit check` and `orbit serve` print (P6.6 D7, D10)', () => {
  it('name each account, its state and its reconnect step, and never a token or a label', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo('drive', stateDir, env, h);
    const lines = accountReport([ID, 'local:missing', 'acct_hosted'], depsOf(stateDir, env, h));

    const account = lines.find((l) => l.event === 'account');
    assert.equal(account?.account, ID);
    assert.equal(account?.status, 'active');
    const text = JSON.stringify(lines);
    assert.equal(text.includes('g-refresh-1'), false);
    assert.equal(text.includes('person@example.test'), false);
    assert.ok(lines.some((l) => l.event === 'warning' && String(l.message).includes('Run: orbit auth missing')));
    assert.ok(lines.some((l) => l.event === 'warning' && String(l.message).includes('Reconnect it through the host application')));
  });

  it('serve runs the account check at start and then once a day, until it is stopped', async () => {
    const stop = new AbortController();
    let checks = 0;
    let now = Date.UTC(2026, 11, 1);
    const clock: Clock = {
      now: () => now,
      async sleep(ms) {
        now += ms;
        if (checks >= 3) stop.abort();
      },
    };
    const ctx = { log } as unknown as Ctx;
    await serve([], ctx, { timezone: 'UTC', stop: stop.signal, clock, random: () => 0, accounts: async () => void checks++ });
    assert.equal(checks, 3);
  });
});

describe('the config names accounts and integrations (P6.6 D10, P6.7 D2)', () => {
  const configWith = (source: string, integ: string) => {
    const path = join(dir(), 'orbit.config.yaml');
    writeFileSync(
      path,
      [
        'integrations:',
        ...integ.split('\n').map((l) => `  ${l}`),
        'jobs:',
        '  - name: j',
        `    source: ${source}`,
        '    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: o, table: t }',
        '',
      ].join('\n'),
    );
    return path;
  };
  const notes = ['notes:', '  provider: notion', '  client_id_env: A', '  client_secret_env: S'].join('\n');

  it('a local account must name a google integration in the config', () => {
    const notion = configWith('{ type: gdrive, account: local:notes, folder_id: root }', notes);
    assert.throws(() => loadConfig(notion), (e) => fail('config')(e) && /is notion, and a Drive or Gmail source needs a google one/.test((e as Error).message));
    const missing = configWith('{ type: gdrive, account: local:nope, folder_id: root }', notes);
    assert.throws(() => loadConfig(missing), (e) => fail('config')(e) && /no integrations entry named 'nope'/.test((e as Error).message));
  });

  it('a vault id is accepted in the config; it is checked against the vault when the job runs', () => {
    const hosted = configWith('{ type: gdrive, account: acct_7f3a, folder_id: root }', notes);
    assert.equal(loadConfig(hosted).jobs[0]?.source.type, 'gdrive');
  });
});

describe('the integration block (P6.7 D2)', () => {
  it('a Notion integration needs a client secret and names no scopes; a Google one names at least one scope', () => {
    assert.equal(integrationSchema.safeParse({ provider: 'notion', client_id_env: 'A' }).success, false);
    assert.equal(integrationSchema.safeParse({ provider: 'notion', client_id_env: 'A', client_secret_env: 'S', scopes: ['x'] }).success, false);
    assert.equal(integrationSchema.safeParse({ provider: 'notion', client_id_env: 'A', client_secret_env: 'S' }).success, true);
    assert.equal(integrationSchema.safeParse({ provider: 'google', client_id_env: 'A' }).success, false);
    assert.equal(integrationSchema.safeParse({ provider: 'gdrive', client_id_env: 'A', scopes: ['x'] }).success, false, 'the provider kind is google or notion');
  });
});
