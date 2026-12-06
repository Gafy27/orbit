import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { controlApi, mintKey } from '../src/control_api.ts';
import { OrbitError } from '../src/error.ts';
import { documentSchema, readDocuments } from '../src/manifest.ts';
import { checkConnection, resolveJob } from '../src/resolve.ts';
import { lowerSecrets, type SecretRef, sealSecret } from '../src/secrets.ts';
import { bearer as auth, jobDoc, memoryStore, start, testKey, testRing } from './support/api.ts';

// P8.4. A connection names its secrets and accounts; a run resolves them in memory. The store is the in-memory one, which has the
// Postgres store's contract. The Postgres-backed run is the P8.6 worker's; its store calls are covered by service_pg.test.ts.

const tenant = 't-acme';
const connection = (name: string, role: 'source' | 'destination', spec: Record<string, unknown>) =>
  documentSchema.parse({ kind: 'Connection', name, role, spec });
const problemsOf = (raws: unknown[]) => readDocuments(raws).problems;

const PG = { type: 'postgres', dsn: { secret: 'app_db_dsn' } };
const COSMOS = { type: 'cosmos', base_url: 'https://cosmos.example.com', org: 'acme', token: { secret: 'cosmos_key' } };
const WORKSPACES = { interval: '30m', source: { connection: 'app_db', table: 'public.workspaces', key: ['id'] }, target: { connection: 'cosmos_prod', table: 'workspaces' } };

describe('secret references (P8.4 D1)', () => {
  it('a reference becomes the `_env` name a connector reads, numbered in the order the spec names them', () => {
    const refs: SecretRef[] = [];
    const lowered = lowerSecrets({ type: 'cosmos', token: { secret: 'cosmos_key' }, nested: { dsn: { secret: 'app_db_dsn' } } }, refs);
    assert.deepEqual(lowered, { type: 'cosmos', token_env: 'ORBIT_SECRET_1', nested: { dsn_env: 'ORBIT_SECRET_2' } });
    assert.deepEqual(refs, [
      { env: 'ORBIT_SECRET_1', secret: 'cosmos_key' },
      { env: 'ORBIT_SECRET_2', secret: 'app_db_dsn' },
    ]);
  });

  it('one run numbers its references once: a second spec continues the count, so two connections never share a name', () => {
    const refs: SecretRef[] = [];
    lowerSecrets({ dsn: { secret: 'a' } }, refs);
    assert.equal(lowerSecrets({ dsn: { secret: 'b' } }, refs).dsn_env, 'ORBIT_SECRET_2');
  });

  it('a field given both ways is refused: the reference and the `_env` name cannot both be the setting', () => {
    assert.throws(() => lowerSecrets({ token: { secret: 'cosmos_key' }, token_env: 'X' }), (e: unknown) => e instanceof OrbitError && /token and token_env/.test(e.message));
  });

  it('a connection holds a secret reference and is checked field by field against its connector\'s own schema', () => {
    assert.deepEqual(problemsOf([{ kind: 'Connection', name: 'app_db', role: 'source', spec: PG }]), []);
    assert.deepEqual(problemsOf([{ kind: 'Connection', name: 'cosmos_prod', role: 'destination', spec: COSMOS }]), []);
  });

  it('a field the connector does not have, or a value of the wrong type, is named by its path', () => {
    assert.match(problemsOf([{ kind: 'Connection', name: 'c', role: 'source', spec: { type: 'postgres', dsn: { secret: 'x' }, nope: 1 } }]).join(), /spec\.nope: not a postgres setting/);
    assert.match(problemsOf([{ kind: 'Connection', name: 'c', role: 'source', spec: { type: 'postgres', lag_seconds: 'soon' } }]).join(), /spec\.lag_seconds/);
  });

  it('the Cosmos key is named token, the field its connector reads; a key that is not a field is refused', () => {
    const spec = { type: 'cosmos', base_url: 'https://cosmos.example.com', org: 'acme', key: { secret: 'cosmos_key' } };
    assert.match(problemsOf([{ kind: 'Connection', name: 'c', role: 'destination', spec }]).join(), /spec\.key_env: not a cosmos setting/);
  });
});

describe('a run resolves a stored job (P8.4 D4)', () => {
  // A store with the job, its two connections and their sealed secrets. Accounts are whatever the test passes in.
  // The job `workspaces` reads app_db and writes cosmos_prod. `extra` adds connections the test needs, each as its role and spec.
  async function stored(
    accounts = new Map<string, { status: string; reason: string | null }>(),
    extra: Record<string, { role: 'source' | 'destination'; spec: Record<string, unknown> }> = {},
  ) {
    const mem = memoryStore([], accounts);
    const all = { app_db: { role: 'source' as const, spec: PG }, cosmos_prod: { role: 'destination' as const, spec: COSMOS }, ...extra };
    for (const [name, c] of Object.entries(all)) await mem.store.putDocument(tenant, connection(name, c.role, c.spec));
    await mem.store.putDocument(tenant, jobDoc('workspaces', WORKSPACES));
    await mem.store.putSecret(tenant, 'app_db_dsn', 'k1', sealSecret(testKey, tenant, 'app_db_dsn', 'postgres://u:pw@db.example.com/app'));
    await mem.store.putSecret(tenant, 'cosmos_key', 'k1', sealSecret(testKey, tenant, 'cosmos_key', 'cosmos-admin-token'));
    return mem;
  }

  it('the job the connectors read: each reference is an `_env` name filled in memory, and the values are the deny list', async () => {
    const mem = await stored();
    const r = await resolveJob(mem.store, testRing().all, tenant, 'workspaces');
    assert.equal(r.job.source.type, 'postgres');
    assert.equal(r.job.source.dsn_env, 'ORBIT_SECRET_1');
    assert.equal(r.job.source.table, 'public.workspaces');
    assert.equal(r.job.target.type, 'cosmos');
    assert.equal(r.job.target.token_env, 'ORBIT_SECRET_2');
    assert.deepEqual(r.env, { ORBIT_SECRET_1: 'postgres://u:pw@db.example.com/app', ORBIT_SECRET_2: 'cosmos-admin-token' });
    assert.deepEqual(r.values.sort(), ['cosmos-admin-token', 'postgres://u:pw@db.example.com/app']);
  });

  it('a secret that is not set fails the job with class config and names the secret, before any connector opens', async () => {
    const mem = await stored();
    mem.secrets.delete(`${tenant}/cosmos_key`);
    await assert.rejects(resolveJob(mem.store, testRing().all, tenant, 'workspaces'), (e: unknown) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'config');
      assert.match(e.message, /secret cosmos_key is not set/);
      assert.ok(!e.message.includes('postgres://'), 'a value never appears in an error');
      return true;
    });
  });

  it('a dead or disabled account fails the job with class auth, and names the account and why', async () => {
    const accounts = new Map([[`${tenant}/acct_1`, { status: 'dead', reason: 'refused' }]]);
    const mem = await stored(accounts, { app_db: { role: 'source', spec: { type: 'gdrive', account: 'acct_1', folder_id: 'root' } } });
    await assert.rejects(resolveJob(mem.store, testRing().all, tenant, 'workspaces'), (e: unknown) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'auth');
      assert.match(e.message, /account acct_1 \(connection app_db\) is dead, refused/);
      return true;
    });
  });

  it('an active account lets the job resolve', async () => {
    const accounts = new Map([[`${tenant}/acct_1`, { status: 'active', reason: null }]]);
    const mem = await stored(accounts, { drive: { role: 'source', spec: { type: 'gdrive', account: 'acct_1', folder_id: 'root' } } });
    await mem.store.putDocument(tenant, jobDoc('drive_job', { source: { connection: 'drive' }, target: { connection: 'cosmos_prod', table: 't' } }));
    const r = await resolveJob(mem.store, testRing().all, tenant, 'drive_job');
    assert.equal(r.job.source.type, 'gdrive');
  });

  it('a setting set on both the connection and the job is refused, and a side must name a connection of its own role', async () => {
    const mem = await stored(new Map(), { lagged: { role: 'source', spec: { ...PG, lag_seconds: 5 } } });
    await mem.store.putDocument(tenant, jobDoc('clash', { source: { connection: 'lagged', table: 'x', key: ['id'], lag_seconds: 9 }, target: { connection: 'cosmos_prod', table: 't' } }));
    await assert.rejects(resolveJob(mem.store, testRing().all, tenant, 'clash'), (e: unknown) => e instanceof OrbitError && /lag_seconds set on both/.test(e.message));
    await mem.store.putDocument(tenant, jobDoc('swapped', { source: { connection: 'cosmos_prod', table: 'x' }, target: { connection: 'app_db', table: 't' } }));
    await assert.rejects(resolveJob(mem.store, testRing().all, tenant, 'swapped'), (e: unknown) => e instanceof OrbitError && /cosmos_prod is a destination connection, and this side needs a source/.test(e.message));
  });

  it('the check opens a connection\'s secrets and reads its account, and sends nothing', async () => {
    const mem = await stored();
    assert.deepEqual(await checkConnection(mem.store, testRing().all, tenant, 'app_db'), { name: 'app_db', role: 'source', secrets: ['app_db_dsn'] });
    mem.secrets.delete(`${tenant}/app_db_dsn`);
    await assert.rejects(checkConnection(mem.store, testRing().all, tenant, 'app_db'), /secret app_db_dsn is not set/);
  });

  it('a secret sealed under a key the ring no longer holds fails the run as config, and does not name the value', async () => {
    const mem = await stored();
    const other = { kid: 'k9', key: Buffer.alloc(32, 9) };
    await mem.store.putSecret(tenant, 'cosmos_key', 'k9', sealSecret(other, tenant, 'cosmos_key', 'cosmos-admin-token'));
    await assert.rejects(resolveJob(mem.store, testRing().all, tenant, 'workspaces'), (e: unknown) => {
      assert.ok(e instanceof OrbitError && e.where === 'config');
      assert.match(e.message, /cosmos_key/);
      assert.ok(!e.message.includes('cosmos-admin-token'));
      return true;
    });
  });
});

// ---- the routes ----

describe('the connection, account and integration routes (P8.4 D1, D5, D6)', () => {
  const admin = mintKey();
  const keys = [{ token: admin.token, row: { id: 'k-admin', tenant_id: tenant, hash: admin.hash, scopes: ['admin'] } }];
  const running: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const r of running) await r.close();
  });

  async function up(accounts = new Map<string, { status: string; reason: string | null }>()) {
    const mem = memoryStore(keys, accounts);
    const server = controlApi({ store: mem.store, ready: async () => {}, log: () => {}, ring: testRing });
    const s = await start(server);
    running.push(s);
    return { ...s, mem };
  }
  const send = (api: { base: string }, method: string, path: string, body?: unknown) =>
    fetch(`${api.base}${path}`, {
      method,
      headers: { ...auth(admin.token), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('check: a connection whose secrets are set is ok, and names its secrets and never a value', async () => {
    const api = await up();
    await api.mem.store.putDocument(tenant, connection('app_db', 'source', PG));
    await api.mem.store.putSecret(tenant, 'app_db_dsn', 'k1', sealSecret(testKey, tenant, 'app_db_dsn', 'postgres://u:pw@h/db'));
    const r = await send(api, 'POST', '/v1/connections/app_db/check');
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /app_db_dsn/);
    assert.ok(!text.includes('postgres://'));
  });

  it('check: a missing secret is a 422 that names the secret; an unknown connection is a 404', async () => {
    const api = await up();
    await api.mem.store.putDocument(tenant, connection('app_db', 'source', PG));
    const r = await send(api, 'POST', '/v1/connections/app_db/check');
    assert.equal(r.status, 422);
    assert.match(await r.text(), /secret app_db_dsn is not set/);
    assert.equal((await send(api, 'POST', '/v1/connections/nope/check')).status, 404);
  });

  it('apply: a connection naming an account that is not stored is refused and nothing is written; a stored account is accepted', async () => {
    const accounts = new Map<string, { status: string; reason: string | null }>();
    const api = await up(accounts);
    const doc = { kind: 'Connection', name: 'drive', role: 'source', spec: { type: 'gdrive', account: 'acct_9', folder_id: 'root' } };
    const refused = await send(api, 'POST', '/v1/apply', { documents: [doc] });
    assert.equal(refused.status, 422);
    assert.match(await refused.text(), /no account acct_9 in this tenant/);
    assert.equal(api.mem.docs.size, 0);
    accounts.set(`${tenant}/acct_9`, { status: 'active', reason: null });
    assert.equal((await send(api, 'POST', '/v1/apply', { documents: [doc] })).status, 200);
  });

  it('PUT integrations/{name} applies the document it names; a different name or another kind is a 422', async () => {
    const api = await up();
    const integ = { kind: 'Integration', name: 'google_main', spec: { provider: 'google', client_id: 'cid', client_secret: { secret: 'google_secret' } } };
    const ok = await send(api, 'PUT', '/v1/integrations/google_main', integ);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { dry_run: false, results: [{ kind: 'Integration', name: 'google_main', action: 'create' }] });
    assert.equal((await send(api, 'PUT', '/v1/integrations/other', integ)).status, 422);
    assert.equal((await send(api, 'PUT', '/v1/integrations/workspaces', { kind: 'Job', name: 'workspaces', spec: {} })).status, 422);
  });
});
