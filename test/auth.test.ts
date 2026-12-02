import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auth, credential } from '../src/auth.ts';
import { OrbitError } from '../src/error.ts';
import { httpClient } from '../src/http.ts';

// P7.5 D2, D3 and the P6.6 token store (D5, D6): the auth schema, the static kinds, and one token per grant in a process.

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const clientFor = (fetch: typeof globalThis.fetch) => httpClient({ label: 'test', fetch, retry: { base_ms: 0, cap_ms: 0 } });
const grant = (token_url: string) => auth.parse({ kind: 'oauth', grant: 'client_credentials', token_url, client_id_env: 'ID', client_secret_env: 'SEC' });
const ENV = { ID: 'client', SEC: 'secret' };

describe('the auth schema accepts only the named fields of each kind (P7.5 D2, D3)', () => {
  it('refuses a literal secret, a missing field, an unknown kind, and a plain-HTTP token endpoint', () => {
    assert.equal(auth.safeParse({ kind: 'bearer', token: 'literal' }).success, false);
    assert.equal(auth.safeParse({ kind: 'api_key', header: 'X-Key' }).success, false);
    assert.equal(auth.safeParse({ kind: 'digest', token_env: 'T' }).success, false);
    assert.equal(auth.safeParse({ kind: 'none', token_env: 'T' }).success, false);
    assert.equal(
      auth.safeParse({ kind: 'oauth', grant: 'client_credentials', token_url: 'http://auth.example.test/token', client_id_env: 'I', client_secret_env: 'S' }).success,
      false,
    );
  });

  it('refuses an api_key header that Orbit sets itself', () => {
    assert.equal(auth.safeParse({ kind: 'api_key', header: 'Authorization', key_env: 'K' }).success, false);
    assert.equal(auth.safeParse({ kind: 'api_key', header: 'x-api-key', key_env: 'K' }).success, true);
  });

  it('the refresh grant is not in the schema yet: only client_credentials is accepted', () => {
    assert.equal(
      auth.safeParse({ kind: 'oauth', grant: 'refresh', token_url: 'https://auth.example.test/token', client_id_env: 'I', client_secret_env: 'S' }).success,
      false,
    );
  });
});

describe('the static kinds resolve from the environment and fail closed (P7.5 D2, D3)', () => {
  const client = clientFor(globalThis.fetch);

  it('a static credential cannot be renewed: recover says so, and a 401 stays final', async () => {
    const c = credential(auth.parse({ kind: 'bearer', token_env: 'T' }), { T: 'x' }, client);
    assert.equal(await c.recover({ Authorization: 'Bearer x' }), false);
    assert.deepEqual(await c.headers(), { Authorization: 'Bearer x' });
  });

  it('a basic user with a colon is a config error, because RFC 7617 user IDs cannot hold one', () => {
    const basic = auth.parse({ kind: 'basic', user_env: 'U', password_env: 'P' });
    assert.throws(() => credential(basic, { U: 'a:b', P: 'p' }, client), (e) => e instanceof OrbitError && e.where === 'config');
  });
});

describe('client credentials share one token per grant in a process (P6.6 D5, D6)', () => {
  it('two callers that arrive together share one token request', async () => {
    let asks = 0;
    const fetch = (async () => {
      asks++;
      await new Promise((ok) => setTimeout(ok, 10));
      return json({ access_token: 't1', expires_in: 3600 });
    }) as typeof globalThis.fetch;
    const client = clientFor(fetch);
    const token = grant('https://auth.store-together.example.test/token');
    const [x, y] = await Promise.all([credential(token, ENV, client).headers(), credential(token, ENV, client).headers()]);
    assert.equal(asks, 1);
    assert.deepEqual(x, { Authorization: 'Bearer t1' });
    assert.deepEqual(y, x);
  });

  it('a 401 on a token another job already renewed does not ask the endpoint again', async () => {
    let asks = 0;
    const fetch = (async () => json({ access_token: `t${++asks}`, expires_in: 3600 })) as typeof globalThis.fetch;
    const client = clientFor(fetch);
    const token = grant('https://auth.store-renewed.example.test/token');
    const mine = credential(token, ENV, client);
    const stale = await mine.headers(); // t1
    await credential(token, ENV, client).recover(stale); // another job renews: t2
    assert.equal(asks, 2);
    assert.equal(await mine.recover(stale), true); // the stale token is not the current one: no request
    assert.equal(asks, 2);
    assert.deepEqual(await mine.headers(), { Authorization: 'Bearer t2' });
  });

  it('a reply without an access token is refused, and no token is kept', async () => {
    const client = clientFor((async () => json({ token_type: 'Bearer' })) as typeof globalThis.fetch);
    const c = credential(grant('https://auth.store-empty.example.test/token'), ENV, client);
    await assert.rejects(c.headers(), (e) => e instanceof OrbitError && /without a usable access token/.test(e.message));
  });
});
