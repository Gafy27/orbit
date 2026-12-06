import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { Client } from 'pg';
import { controlApi, mintKey } from '../src/control_api.ts';
import { deliverWebhooks, signature } from '../src/host.ts';
import { readDocuments } from '../src/manifest.ts';
import { serviceStore } from '../src/service_pg.ts';
import { sealSecret } from '../src/secrets.ts';
import { migrateClient } from '../src/vault_pg.ts';
import { bearer, start, testKey, testRing } from './support/api.ts';

// P8.5 end to end, against a real Postgres. The provider and the webhook receiver are stubs at the fetch seam; everything else is
// the production code: the router, the store, the sealing, the consent, the revoke and the signed delivery.
//   ORBIT_SERVICE_TEST_DSN=postgres://user:pass@127.0.0.1:5432/db node --test test/host_pg.test.ts

const dsn = process.env.ORBIT_SERVICE_TEST_DSN;
const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const APP = 'https://app.example';
const WEBHOOK = 'https://hooks.example/orbit';
const PUBLIC = 'https://orbit.example.test';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('connect for host applications (P8.5), against Postgres', { skip: dsn ? false : 'set ORBIT_SERVICE_TEST_DSN to run' }, () => {
  const client = new Client({ connectionString: dsn });
  const schema = `orbit_host_${randomBytes(6).toString('hex')}`;
  const sent: { url: string; method: string; body: string | undefined; headers: Record<string, string> }[] = [];
  let server: Awaited<ReturnType<typeof start>> | undefined;
  let admin = '';
  let connect = '';

  // The provider and the receiver. Anything else is a failure the test can see.
  const stub: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    sent.push({ url, method: init?.method ?? 'GET', body, headers: (init?.headers ?? {}) as Record<string, string> });
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'at-secret-1', refresh_token: 'rt-secret-1', expires_in: 3600, scope: DRIVE });
    if (url.startsWith('https://www.googleapis.com/drive/v3/about')) return json({ user: { emailAddress: 'pat@example.com', permissionId: 'perm-7' } });
    if (url === 'https://oauth2.googleapis.com/revoke') return new Response('', { status: 200 });
    if (url === WEBHOOK) return new Response('', { status: 204 });
    return new Response('unexpected', { status: 500 });
  };

  after(async () => {
    await server?.close();
    await client.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
    await client.end().catch(() => {});
  });

  // Sets up a tenant with an admin key, a connect key, a Google integration, a destination and the two secrets.
  it('stores the setup the flow needs', async () => {
    await client.connect();
    await migrateClient(client, schema);
    const store = serviceStore(client, schema);
    const tenant = await store.createTenant('cosmos');
    const a = mintKey();
    const c = mintKey();
    await store.createKey(tenant, { name: 'admin', prefix: a.prefix, hash: a.hash, scopes: ['admin'] });
    await store.createKey(tenant, { name: 'host', prefix: c.prefix, hash: c.hash, scopes: ['connect'] });
    admin = a.token;
    connect = c.token;
    const [integration] = readDocuments([
      { kind: 'Integration', name: 'google', spec: { provider: 'google', client_id: 'client-id-1', client_secret: { secret: 'google_secret' }, scopes: [DRIVE] } },
    ]).docs;
    const [destination] = readDocuments([
      { kind: 'Connection', name: 'warehouse', role: 'destination', spec: { type: 'cosmos', base_url: 'https://cosmos.example', org: 'acme', table: 'rows' } },
    ]).docs;
    assert(integration && destination);
    await store.putDocument(tenant, integration);
    await store.putDocument(tenant, destination);
    await store.putSecret(tenant, 'google_secret', testKey.kid, sealSecret(testKey, tenant, 'google_secret', 'google-client-secret'));
    await store.putSecret(tenant, 'hook_secret', testKey.kid, sealSecret(testKey, tenant, 'hook_secret', 'whsec_test'));
    server = await start(controlApi({ store, ready: async () => {}, log: () => {}, ring: testRing, publicUrl: PUBLIC, fetch: stub }));
  });

  const api = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${server?.base}${path}`, {
      method,
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('the tenant names its return origin and its webhook (PUT /v1/tenant)', async () => {
    const r = await api('PUT', '/v1/tenant', admin, { allowed_redirects: [APP], webhook_url: WEBHOOK, webhook_secret: 'hook_secret' });
    assert.equal(r.status, 200, await r.clone().text());
    const forbidden = await api('PUT', '/v1/tenant', connect, { allowed_redirects: [APP] });
    assert.equal(forbidden.status, 403, 'a connect key may not change the tenant');
  });

  // Mints a token for an owner, runs the browser steps, and returns the account id the callback sends back.
  async function connectFor(owner: string, visibility: 'member' | 'tenant' = 'member'): Promise<{ account: string; location: string }> {
    const minted = await api('POST', '/v1/connect/tokens', connect, { owner, integration: 'google', visibility, redirect_to: `${APP}/after` });
    assert.equal(minted.status, 201, await minted.clone().text());
    const { token } = (await minted.json()) as { token: string };
    const started = await fetch(`${server?.base}/connect/${token}`, { redirect: 'manual' });
    assert.equal(started.status, 302);
    const authorize = new URL(started.headers.get('location') ?? '');
    assert.equal(authorize.origin + authorize.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(authorize.searchParams.get('redirect_uri'), `${PUBLIC}/connect/callback`);
    const browser = /orbit_connect=([^;]+)/.exec(started.headers.get('set-cookie') ?? '')?.[1];
    assert(browser, 'the start page sets the browser cookie');
    const state = authorize.searchParams.get('state') ?? '';
    const done = await fetch(`${server?.base}/connect/callback?state=${state}&code=code-1`, {
      redirect: 'manual',
      headers: { cookie: `orbit_connect=${browser}` },
    });
    assert.equal(done.status, 302);
    const location = done.headers.get('location') ?? '';
    const account = new URL(location).searchParams.get('account');
    assert(account !== null && account.startsWith('acct_'), `the callback returns the account id, got ${location}`);
    return { account, location };
  }

  let account = '';
  it('a consent stores the account for the owner and returns it to the host', async () => {
    const r = await connectFor('user_7');
    account = r.account;
    assert.equal(new URL(r.location).origin, APP);
  });

  it('a connect token is one use, and its page leaves nothing behind for a replay', async () => {
    const minted = await api('POST', '/v1/connect/tokens', connect, { owner: 'user_7', integration: 'google', redirect_to: `${APP}/after` });
    const { token } = (await minted.json()) as { token: string };
    const first = await fetch(`${server?.base}/connect/${token}`, { redirect: 'manual' });
    assert.equal(first.status, 302);
    const replay = await fetch(`${server?.base}/connect/${token}`, { redirect: 'manual' });
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /cannot be used/);
  });

  it('the callback needs the browser that started the consent', async () => {
    const minted = await api('POST', '/v1/connect/tokens', connect, { owner: 'user_7', integration: 'google', redirect_to: `${APP}/after` });
    const { token } = (await minted.json()) as { token: string };
    const started = await fetch(`${server?.base}/connect/${token}`, { redirect: 'manual' });
    const state = new URL(started.headers.get('location') ?? '').searchParams.get('state');
    const stranger = await fetch(`${server?.base}/connect/callback?state=${state}&code=code-1`, { redirect: 'manual' });
    assert.equal(stranger.status, 400, 'no cookie, no account');
  });

  it('a second consent for the same person joins the same account (a reconnect keeps its id)', async () => {
    const again = await connectFor('user_7');
    assert.equal(again.account, account);
  });

  it('a host sees only its own owners, and no token ever leaves the server', async () => {
    const listed = await api('GET', '/v1/accounts?owner=user_7', connect);
    const text = await listed.text();
    assert.equal(listed.status, 200);
    const body = JSON.parse(text) as { items: { id: string; status: string; subject: { label: string } }[] };
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.status, 'active');
    assert.equal(body.items[0]?.subject.label, 'pat@example.com');
    for (const secret of ['rt-secret-1', 'at-secret-1', 'google-client-secret']) assert.ok(!text.includes(secret), 'a secret is never returned');
    const other = await api('GET', '/v1/accounts?owner=user_8', connect);
    assert.deepEqual(((await other.json()) as { items: unknown[] }).items, []);
  });

  let sync = '';
  it('a sync is a job with the owner, from the owner\'s own account', async () => {
    const r = await api('POST', '/v1/syncs', connect, {
      owner: 'user_7',
      account,
      source: { type: 'gdrive', folder_id: 'root' },
      destination: 'warehouse',
      schedule: { interval: '1h' },
    });
    assert.equal(r.status, 201, await r.clone().text());
    sync = ((await r.json()) as { sync: string }).sync;
    const listed = (await (await api('GET', '/v1/syncs?owner=user_7', connect)).json()) as { items: { sync: string; enabled: boolean }[] };
    assert.deepEqual(listed.items.map((s) => [s.sync, s.enabled]), [[sync, true]]);
  });

  it('another owner cannot use that account, and a bad source is refused with the manifest rules', async () => {
    const stolen = await api('POST', '/v1/syncs', connect, {
      owner: 'user_8',
      account,
      source: { type: 'gdrive', folder_id: 'root' },
      destination: 'warehouse',
      schedule: { interval: '1h' },
    });
    assert.equal(stolen.status, 404);
    const bad = await api('POST', '/v1/syncs', connect, {
      owner: 'user_7',
      account,
      source: { type: 'gdrive', folder_id: 'root', bogus: true },
      destination: 'warehouse',
      schedule: { interval: '1h' },
    });
    assert.equal(bad.status, 422);
    assert.match(await bad.text(), /not a gdrive setting/);
  });

  it('removing the account revokes its grant, stops its sync, and sends a signed event', async () => {
    const removed = await api('DELETE', `/v1/accounts/${account}?owner=user_7`, connect);
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(await removed.json(), { deleted: account, provider: 'revoked', paused_syncs: 1 });
    const revoke = sent.find((s) => s.url === 'https://oauth2.googleapis.com/revoke');
    assert.ok(revoke?.body?.includes('token=rt-secret-1'), 'the refresh token is sent to the provider, and to nobody else');

    const paused = (await (await api('GET', `/v1/syncs/${sync}`, connect)).json()) as { enabled: boolean; paused_reason: string };
    assert.equal(paused.enabled, false);
    assert.equal(paused.paused_reason, 'account_deleted');

    const store = serviceStore(client, schema);
    const ring = testRing;
    await deliverWebhooks({ store, ring, publicUrl: PUBLIC, fetch: stub, log: () => {} });
    const hook = sent.find((s) => s.url === WEBHOOK);
    assert.ok(hook, 'the event is delivered');
    const body = hook.body ?? '';
    const parsed = JSON.parse(body) as { event: string; data: Record<string, unknown> };
    assert.equal(parsed.event, 'account.deleted');
    assert.deepEqual(parsed.data, { account, owner: 'user_7', integration: 'google' });
    const sig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(hook.headers['Orbit-Signature'] ?? '');
    assert(sig, 'the signature has the t= and v1= shape');
    assert.equal(sig[2], createHmac('sha256', 'whsec_test').update(`${sig[1]}.${body}`).digest('hex'));
    assert.equal(sig[2], signature('whsec_test', Number(sig[1]), body).split('v1=')[1]);
  });

  it('a removed account is not found again, and the sync can be deleted', async () => {
    assert.equal((await api('DELETE', `/v1/accounts/${account}?owner=user_7`, connect)).status, 404);
    assert.equal((await api('DELETE', `/v1/syncs/${sync}`, connect)).status, 200);
    assert.equal((await api('GET', `/v1/syncs/${sync}`, connect)).status, 404);
  });

  // ---- P8.7: many members per tenant. The shared integration allows tenant-shared accounts; the members below are private unless
  // they share. The provider stub returns one subject for every consent, so each member's connection is a different row by owner.

  let annAccount = '';
  let benAccount = '';
  let shared = '';
  let annSync = '';
  let benSync = '';
  let benSharedSync = '';
  const revokes = () => sent.filter((s) => s.url === 'https://oauth2.googleapis.com/revoke').length;
  const syncBody = (owner: string, account: string) => ({
    owner,
    account,
    source: { type: 'gdrive', folder_id: 'root' },
    destination: 'warehouse',
    schedule: { interval: '1h' },
  });

  it('a tenant can share an account only when its integration allows it (P8.7 D2)', async () => {
    const refused = await api('POST', '/v1/connect/tokens', connect, { owner: 'ben', integration: 'google', visibility: 'tenant', redirect_to: `${APP}/after` });
    assert.equal(refused.status, 422);
    assert.match(await refused.text(), /allow_tenant_shared/);
    const put = await api('PUT', '/v1/integrations/google', admin, {
      kind: 'Integration',
      name: 'google',
      spec: { provider: 'google', client_id: 'client-id-1', client_secret: { secret: 'google_secret' }, scopes: [DRIVE], allow_tenant_shared: true },
    });
    assert.equal(put.status, 200, await put.clone().text());
  });

  it('each member connects their own account; another member cannot read, remove or sync it (P8.7 D2, D3)', async () => {
    annAccount = (await connectFor('ann')).account;
    benAccount = (await connectFor('ben')).account;
    assert.notEqual(annAccount, benAccount, 'two members who connect the same provider account get two rows');

    assert.equal((await api('GET', `/v1/accounts/${annAccount}?owner=ben`, connect)).status, 404);
    assert.equal((await api('DELETE', `/v1/accounts/${annAccount}?owner=ben`, connect)).status, 404);
    assert.equal((await api('POST', '/v1/syncs', connect, syncBody('ben', annAccount))).status, 404);
    assert.equal((await api('GET', `/v1/accounts/${annAccount}?owner=ann`, connect)).status, 200);
  });

  it('a connect key must name the member; the admin key may list the whole tenant', async () => {
    const unnamed = await api('GET', '/v1/accounts', connect);
    assert.equal(unnamed.status, 422);
    assert.match(await unnamed.text(), /owner is required/);
    const everything = (await (await api('GET', '/v1/accounts', admin)).json()) as { items: { id: string }[] };
    assert.ok(everything.items.some((a) => a.id === annAccount) && everything.items.some((a) => a.id === benAccount));
  });

  it('a member can share an account with the tenant, and every member can then use it (P8.7 D2, D3)', async () => {
    shared = (await connectFor('ben', 'tenant')).account;
    const ann = (await (await api('GET', '/v1/accounts?owner=ann', connect)).json()) as { items: { id: string }[] };
    assert.ok(ann.items.some((a) => a.id === shared), 'a member sees the tenant-shared accounts');
    assert.ok(!ann.items.some((a) => a.id === benAccount), 'and none of another member\'s private accounts');

    const got = (await (await api('GET', `/v1/accounts/${shared}?owner=ann`, connect)).json()) as Record<string, unknown>;
    assert.equal(got.visibility, 'tenant');
    assert.equal(got.connected_by, 'ben', 'the member who connected it is recorded');
    assert.ok(!JSON.stringify(got).includes('rt-secret-1'), 'no token in an account');

    const made = await api('POST', '/v1/syncs', connect, syncBody('ann', shared));
    assert.equal(made.status, 201, await made.clone().text());
    annSync = ((await made.json()) as { sync: string }).sync;
  });

  it('the browser cannot change the visibility: a callback that names another is the same account', async () => {
    const minted = await api('POST', '/v1/connect/tokens', connect, { owner: 'cy', integration: 'google', visibility: 'member', redirect_to: `${APP}/after` });
    const { token } = (await minted.json()) as { token: string };
    const started = await fetch(`${server?.base}/connect/${token}`, { redirect: 'manual' });
    const browser = /orbit_connect=([^;]+)/.exec(started.headers.get('set-cookie') ?? '')?.[1];
    const state = new URL(started.headers.get('location') ?? '').searchParams.get('state');
    const done = await fetch(`${server?.base}/connect/callback?state=${state}&code=code-1&visibility=tenant&owner=ann`, {
      redirect: 'manual',
      headers: { cookie: `orbit_connect=${browser}` },
    });
    const id = new URL(done.headers.get('location') ?? '').searchParams.get('account');
    const got = (await (await api('GET', `/v1/accounts/${id}?owner=cy`, connect)).json()) as { visibility: string; owner: string };
    assert.equal(got.visibility, 'member');
    assert.equal(got.owner, 'cy');
  });

  it('the syncs of two members run on their own accounts, and a member cannot use another member\'s account (P8.7 D2)', async () => {
    benSync = ((await (await api('POST', '/v1/syncs', connect, syncBody('ben', benAccount))).json()) as { sync: string }).sync;
    benSharedSync = ((await (await api('POST', '/v1/syncs', connect, syncBody('ben', shared))).json()) as { sync: string }).sync;
    const list = (await (await api('GET', '/v1/syncs?owner=ben', connect)).json()) as { items: { sync: string }[] };
    assert.deepEqual(list.items.map((s) => s.sync).sort(), [benSync, benSharedSync].sort());
    assert.equal((await api('POST', '/v1/syncs', connect, syncBody('ann', benAccount))).status, 404);
  });

  it('a removal shows its list first, and a dry run changes nothing (P8.7 D5)', async () => {
    const dry = await api('DELETE', '/v1/accounts?owner=ben&dry_run=true', connect);
    assert.equal(dry.status, 200, await dry.clone().text());
    assert.deepEqual(await dry.json(), {
      owner: 'ben',
      dry_run: true,
      items: [
        { account: benAccount, integration: 'google', action: 'delete' },
        { account: shared, integration: 'google', action: 'unlink' },
      ],
    });
    assert.equal((await api('GET', `/v1/accounts/${benAccount}?owner=ben`, connect)).status, 200);
    assert.equal(((await (await api('GET', `/v1/syncs/${benSync}`, connect)).json()) as { enabled: boolean }).enabled, true);
  });

  it('removing a member revokes and deletes only their private accounts, pauses only their syncs, and keeps the shared account (P8.7 D5)', async () => {
    const before = revokes();
    const removed = await api('DELETE', '/v1/accounts?owner=ben', connect);
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(await removed.json(), {
      owner: 'ben',
      dry_run: false,
      items: [
        { account: benAccount, integration: 'google', action: 'deleted', provider: 'revoked' },
        { account: shared, integration: 'google', action: 'unlinked' },
      ],
      paused_syncs: 2,
    });
    assert.equal(revokes() - before, 1, 'one provider revoke: the member\'s private account, and not the shared one');

    assert.equal((await api('GET', `/v1/accounts/${benAccount}`, admin)).status, 404);
    const kept = (await (await api('GET', `/v1/accounts/${shared}`, admin)).json()) as { visibility: string; connected_by: string | null };
    assert.equal(kept.visibility, 'tenant');
    assert.equal(kept.connected_by, null, 'the removed member no longer appears on the shared account');

    for (const s of [benSync, benSharedSync]) {
      const row = (await (await api('GET', `/v1/syncs/${s}`, connect)).json()) as { enabled: boolean; paused_reason: string };
      assert.deepEqual([row.enabled, row.paused_reason], [false, 'account_deleted']);
    }
    const others = (await (await api('GET', `/v1/syncs/${annSync}`, connect)).json()) as { enabled: boolean };
    assert.equal(others.enabled, true, 'another member\'s sync on the shared account keeps running');
  });

  it('the audit keeps who connected and removed each account, and a repeat removal finds nothing left to do', async () => {
    const events = await client.query<{ kind: string; owner: string; connected_by: string | null }>(
      `select kind, owner, connected_by from "${schema}".account_events where account_id = $1 and kind = 'deleted'`,
      [benAccount],
    );
    assert.deepEqual(events.rows, [{ kind: 'deleted', owner: 'ben', connected_by: 'ben' }]);

    const again = await api('DELETE', '/v1/accounts?owner=ben', connect);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { owner: 'ben', dry_run: false, items: [], paused_syncs: 0 });
  });
});
