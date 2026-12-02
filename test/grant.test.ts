import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { OrbitError } from '../src/error.ts';
import { consent, grantCredential, type CredentialConfig } from '../src/grant.ts';

// P6.6: the consent (loopback + PKCE), the sealed store, the Credential seam, dead grants, and `orbit auth` on the CLI.
// The fake Google checks the PKCE verifier against the challenge sent to the authorize URL, and refuses a stale refresh token.

const realFetch = globalThis.fetch;
const REFRESH = 'refresh-sentinel-7f3a9c';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// RFC 7636 S256: the challenge is the SHA-256 of the verifier, base64url.
const s256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');
const fastRetry = { base_ms: 0, cap_ms: 0 };
const cfg: CredentialConfig = {
  provider: 'gdrive',
  client_id_env: 'GID',
  client_secret_env: 'GSEC',
  scopes: ['https://www.googleapis.com/auth/drive.readonly'],
};
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-grant-'));
const envWith = (extra: Record<string, string | undefined> = {}) => ({
  ORBIT_TOKEN_KEY: randomBytes(32).toString('base64'),
  GID: 'client-id',
  GSEC: 'client-secret',
  ...extra,
});

// One Google: the token endpoint, the account lookup, and a browser that completes the redirect with a code.
function harness() {
  const g = {
    challenge: '',
    authorizeUrl: '',
    refresh: REFRESH, // the refresh token Google currently accepts
    rotate: undefined as string | undefined, // a refresh reply that rotates the refresh token
    issueRefresh: true,
    revoked: false,
    calls: [] as string[], // the grant_type of each token request
    issued: 0,
    wrongState: false,
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(url, init);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init?.body));
      const grant = form.get('grant_type') ?? '';
      g.calls.push(grant);
      if (grant === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        if (s256(verifier) !== g.challenge)return json({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
        return json({ access_token: `access-${++g.issued}`, expires_in: 3600, ...(g.issueRefresh ? { refresh_token: REFRESH } : {}) });
      }
      if (g.revoked || form.get('refresh_token') !== g.refresh) {
        return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      }
      if (g.rotate !== undefined) g.refresh = g.rotate;
      return json({ access_token: `access-${++g.issued}`, expires_in: 3600, ...(g.rotate ? { refresh_token: g.rotate } : {}) });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/about')) return json({ user: { emailAddress: 'person@example.test' } });
    return json({ error: 'not_found' }, 404);
  }) as typeof globalThis.fetch;
  const browse = (u: string) => {
    const q = new URL(u).searchParams;
    g.authorizeUrl = u;
    g.challenge = q.get('code_challenge') ?? '';
    const state = g.wrongState ? 'not-the-state' : q.get('state');
    void realFetch(`${q.get('redirect_uri')}?code=code-1&state=${state}`).then((r) => r.text()).catch(() => {});
  };
  return { g, fetch, browse };
}
const logs: Record<string, unknown>[] = [];
const log = (e: Record<string, unknown>) => logs.push(e);

async function consentTo(stateDir: string, env: Record<string, string | undefined>, h: ReturnType<typeof harness>) {
  return consent('drive', cfg, { env: env as Record<string, string>, stateDir, log, fetch: h.fetch, retry: fastRetry, openUrl: h.browse, waitMs: 5_000 });
}

const deps = (stateDir: string, env: Record<string, string | undefined>, h: ReturnType<typeof harness>) => ({
  env: env as Record<string, string>,
  stateDir,
  fetch: h.fetch,
  retry: fastRetry,
});

describe('orbit auth: the loopback consent with PKCE stores a sealed grant (P6.6 D2, D4)', () => {
  it('asks for offline access with PKCE S256, stores the grant at mode 600, and keeps the refresh token out of the file', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    const account = await consentTo(stateDir, env, h);

    assert.equal(account, 'person@example.test');
    const q = new URL(h.g.authorizeUrl).searchParams;
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('scope'), cfg.scopes.join(' '));
    assert.match(q.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/$/);

    const file = join(stateDir, 'tokens', 'drive.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(REFRESH), false, 'the refresh token is sealed, never plain');
    assert.equal(text.includes('person@example.test'), false, 'the account is sealed too');

    const printed = JSON.stringify(logs);
    assert.equal(printed.includes(REFRESH), false);
    assert.equal(printed.includes('access-1'), false, 'no access token is logged');
    assert.ok(logs.some((e) => e.event === 'auth_stored' && e.account === 'person@example.test'));
  });

  it('refuses a redirect whose state does not match, and stores nothing', async () => {
    const stateDir = dir();
    const h = harness();
    h.g.wrongState = true;
    await assert.rejects(consentTo(stateDir, envWith(), h), (e) => e instanceof OrbitError && e.where === 'auth');
    assert.throws(() => readFileSync(join(stateDir, 'tokens', 'drive.json')), { code: 'ENOENT' });
  });

  it('fails clearly when Google sends no refresh token, and stores nothing', async () => {
    const stateDir = dir();
    const h = harness();
    h.g.issueRefresh = false;
    await assert.rejects(consentTo(stateDir, envWith(), h), (e) => e instanceof OrbitError && /no refresh token/.test(e.message));
    assert.throws(() => readFileSync(join(stateDir, 'tokens', 'drive.json')), { code: 'ENOENT' });
  });
});

describe('the token provider hands out access tokens and renews them once (P6.6 D1, D5, D6)', () => {
  it('a fresh stored token is reused, and a 401 after another job renewed does not ask the endpoint again', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo(stateDir, env, h);
    const before = h.g.calls.length;

    const cred = grantCredential('drive', cfg, deps(stateDir, env, h));
    assert.deepEqual(await cred.headers(), { Authorization: 'Bearer access-1' });
    assert.equal(h.g.calls.length, before, 'no token request for a fresh token');

    assert.equal(await cred.recover({ Authorization: 'Bearer old' }), true);
    assert.equal(h.g.calls.length, before, 'the live token differs from the rejected one: no refresh');
  });

  it('two jobs that need a renewal at once share one refresh', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo(stateDir, env, h);
    const before = h.g.calls.length;

    const a = grantCredential('drive', cfg, deps(stateDir, env, h));
    const b = grantCredential('drive', cfg, deps(stateDir, env, h));
    await Promise.all([a.recover({ Authorization: 'Bearer x' }), b.recover({ Authorization: 'Bearer x' })]);
    assert.deepEqual(h.g.calls.slice(before), ['refresh_token']);
  });

  it('a rotated refresh token is written back, and the next renewal sends the new one', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo(stateDir, env, h);
    h.g.rotate = 'refresh-rotated-2';
    const cred = grantCredential('drive', cfg, deps(stateDir, env, h));

    await cred.recover({ Authorization: 'Bearer x' });
    const current = (await cred.headers()).Authorization ?? '';
    await cred.recover({ Authorization: current }); // a 401 on the live token: a second renewal, sent with the rotated token
    assert.equal(h.g.refresh, 'refresh-rotated-2');
    assert.equal(h.g.calls.filter((c) => c === 'refresh_token').length, 2);
  });

  it('a refused refresh marks the grant dead, names the command, and never asks again until a new grant is stored', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo(stateDir, env, h);
    h.g.revoked = true;
    const cred = grantCredential('drive', cfg, deps(stateDir, env, h));

    await assert.rejects(cred.recover({ Authorization: 'Bearer x' }), (e) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'auth');
      assert.match(e.message, /orbit auth drive/);
      return true;
    });
    const asked = h.g.calls.length;
    await assert.rejects(cred.recover({ Authorization: 'Bearer x' }), (e) => e instanceof OrbitError && e.where === 'auth');
    assert.equal(h.g.calls.length, asked, 'a dead grant is not sent to the endpoint again');

    h.g.revoked = false;
    await consentTo(stateDir, env, h);
    assert.deepEqual(await cred.headers(), { Authorization: `Bearer access-${h.g.issued}` }, 'a new grant works without a restart');
  });
});

describe('the store fails closed (P6.6 D4)', () => {
  it('a missing key is a config error, and a wrong key is refused on read', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    await consentTo(stateDir, env, h);

    assert.throws(() => grantCredential('drive', cfg, deps(stateDir, { ...env, ORBIT_TOKEN_KEY: undefined }, h)), (e) => e instanceof OrbitError && e.where === 'config');
    const wrong = grantCredential('drive', cfg, deps(stateDir, envWith({ GID: 'client-id', GSEC: 'client-secret' }), h));
    await assert.rejects(wrong.headers(), (e) => e instanceof OrbitError && e.where === 'config');
  });

  it('no stored grant says to run orbit auth; a token file moved to another name does not open', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith();
    const missing = grantCredential('drive', cfg, deps(stateDir, env, h));
    await assert.rejects(missing.headers(), (e) => e instanceof OrbitError && e.where === 'auth' && /orbit auth drive/.test(e.message));

    await consentTo(stateDir, env, h);
    mkdirSync(join(stateDir, 'tokens'), { recursive: true });
    copyFileSync(join(stateDir, 'tokens', 'drive.json'), join(stateDir, 'tokens', 'other.json'));
    const moved = grantCredential('other', cfg, deps(stateDir, env, h));
    await assert.rejects(moved.headers(), (e) => e instanceof OrbitError && e.where === 'config');
  });
});

describe('orbit auth CREDENTIAL on the command line (P6.6 D2)', () => {
  const writeConfig = (stateDir: string) => {
    const path = join(stateDir, 'orbit.config.yaml');
    writeFileSync(
      path,
      [
        'jobs:',
        '  - name: j',
        '    source: { type: postgres, dsn_env: DSN, table: public.t, key: [id] }',
        '    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: o, table: t }',
        'credentials:',
        '  drive:',
        '    provider: gdrive',
        '    client_id_env: GID',
        '    client_secret_env: GSEC',
        '    scopes: [https://www.googleapis.com/auth/drive.readonly]',
        '',
      ].join('\n'),
    );
    return path;
  };

  it('stores a grant for a configured credential and exits 0', async () => {
    const stateDir = dir();
    const h = harness();
    const env = envWith({ ORBIT_CONFIG: writeConfig(stateDir), ORBIT_STATE_DIR: stateDir });
    const code = await main(['auth', 'drive'], { env, log, fetch: h.fetch, retry: fastRetry, openUrl: h.browse });
    assert.equal(code, 0);
    assert.ok(logs.some((e) => e.event === 'auth_stored'));
  });

  it('an unknown credential is a config error that lists the configured ones', async () => {
    const stateDir = dir();
    const env = envWith({ ORBIT_CONFIG: writeConfig(stateDir), ORBIT_STATE_DIR: stateDir });
    const before = logs.length;
    const code = await main(['auth', 'nope'], { env, log });
    assert.equal(code, 2);
    const failed = logs.slice(before).find((e) => e.event === 'failed');
    assert.equal(failed?.where, 'config');
    assert.match(String(failed?.error), /one of: drive/);
  });
});
