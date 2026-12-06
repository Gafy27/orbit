import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { Client } from 'pg';
import { controlApi, mintKey, type Log, type Ring } from '../src/control_api.ts';
import { OrbitError } from '../src/error.ts';
import { documentSchema } from '../src/manifest.ts';
import { serviceStore } from '../src/service_pg.ts';
import { bootstrap } from '../src/service_main.ts';
import { openSecret } from '../src/secrets.ts';
import { migrateClient } from '../src/vault_pg.ts';
import { bearer as auth, jobDoc, memoryStore, sha, start, testRing } from './support/api.ts';

// P8.2, P8.3, P8.4. The routing, the key check, the validation, the audit line, apply and the secrets routes run against an
// in-memory store: no database needed. The last block runs the API against Postgres, skipped unless a test database is named:
//   ORBIT_SERVICE_TEST_DSN=postgres://user:pass@127.0.0.1:5432/db node --test test/control_api.test.ts

describe('the control API (P8.2)', () => {
  const admin = mintKey();
  const connectOnly = mintKey();
  const other = mintKey();
  const keys = [
    { token: admin.token, row: { id: 'k-admin', tenant_id: 't-acme', hash: admin.hash, scopes: ['admin'] } },
    { token: connectOnly.token, row: { id: 'k-connect', tenant_id: 't-acme', hash: connectOnly.hash, scopes: ['connect'] } },
    { token: other.token, row: { id: 'k-other', tenant_id: 't-globex', hash: other.hash, scopes: ['admin'] } },
  ];

  const running: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const r of running) await r.close();
  });

  async function up(opts: { ready?: () => Promise<void>; log?: Log; ring?: () => Ring } = {}) {
    const mem = memoryStore(keys);
    const logs: Record<string, unknown>[] = [];
    const server = controlApi({
      store: mem.store,
      ready: opts.ready ?? (async () => {}),
      log: opts.log ?? ((e) => logs.push(e)),
      ring: opts.ring ?? testRing,
    });
    const s = await start(server);
    running.push(s);
    return { ...s, mem, logs };
  }

  it('health needs no key; readiness reports a database that is not ready as 503', async () => {
    const api = await up({ ready: async () => Promise.reject(new Error('no route to host')) });
    assert.equal((await fetch(`${api.base}/healthz`)).status, 200);
    const r = await fetch(`${api.base}/readyz`);
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'unavailable');
  });

  it('every other route needs a key that is known; a wrong secret is the same 401 as a missing key', async () => {
    const api = await up();
    assert.equal((await fetch(`${api.base}/v1/jobs`)).status, 401);
    const wrong = `orb_${admin.prefix}_${'A'.repeat(43)}`;
    const r = await fetch(`${api.base}/v1/jobs`, { headers: auth(wrong) });
    assert.equal(r.status, 401);
    assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'unauthorized');
  });

  it('a connect-scoped key cannot reach an admin route', async () => {
    const api = await up();
    const r = await fetch(`${api.base}/v1/jobs`, { headers: auth(connectOnly.token) });
    assert.equal(r.status, 403);
  });

  it('the key fixes the tenant: a list and a read use the key\'s tenant, and another tenant\'s name is not found', async () => {
    const api = await up();
    api.mem.docs.set('t-globex/jobs/drive', jobDoc('drive'));
    const list = await fetch(`${api.base}/v1/jobs`, { headers: auth(admin.token) });
    assert.deepEqual(await list.json(), { items: [] });
    assert.equal((await fetch(`${api.base}/v1/jobs/drive`, { headers: auth(admin.token) })).status, 404);
    assert.equal((await fetch(`${api.base}/v1/jobs/drive`, { headers: auth(other.token) })).status, 200);
    assert.deepEqual(api.mem.calls.find((c) => c.method === 'list')?.args, ['jobs', 't-acme', 50]);
  });

  it('a read returns the manifest document: kind, name and spec, with no tenant id', async () => {
    const api = await up();
    api.mem.docs.set('t-acme/connections/app_db', documentSchema.parse({
      kind: 'Connection',
      name: 'app_db',
      role: 'source',
      spec: { type: 'postgres', dsn: { secret: 'app_db_dsn' } },
    }));
    const r = (await (await fetch(`${api.base}/v1/connections/app_db`, { headers: auth(admin.token) })).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(r).sort(), ['kind', 'name', 'role', 'spec']);
    assert.equal(r.kind, 'Connection');
  });

  it('list limits are checked with zod: the default is 50, and 0 or 201 is a 422 with the issues', async () => {
    const api = await up();
    const bad = await fetch(`${api.base}/v1/jobs?limit=201`, { headers: auth(admin.token) });
    assert.equal(bad.status, 422);
    const body = (await bad.json()) as { error: { code: string; issues: unknown[] } };
    assert.equal(body.error.code, 'invalid');
    assert.ok(body.error.issues.length > 0);
    assert.equal((await fetch(`${api.base}/v1/jobs?limit=0`, { headers: auth(admin.token) })).status, 422);
    assert.equal((await fetch(`${api.base}/v1/jobs?limit=200`, { headers: auth(admin.token) })).status, 200);
  });

  it('a path value that cannot be a name or an id is a 404 and never reaches the store', async () => {
    const api = await up();
    assert.equal((await fetch(`${api.base}/v1/runs/not-a-uuid`, { headers: auth(admin.token) })).status, 404);
    assert.equal((await fetch(`${api.base}/v1/jobs/${encodeURIComponent('bad name')}`, { headers: auth(admin.token) })).status, 404);
    assert.equal(api.mem.calls.length, 0);
  });

  it('an unknown route is a 404, and a missing resource is a 404 with one code', async () => {
    const api = await up();
    const unknown = await fetch(`${api.base}/v1/nope`, { headers: auth(admin.token) });
    assert.equal(unknown.status, 404);
    const missing = await fetch(`${api.base}/v1/connections/app_db`, { headers: auth(admin.token) });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'not_found');
  });

  it('a write logs one audit line with the key id, the route and the resource, and never the token', async () => {
    const api = await up();
    api.mem.docs.set('t-acme/jobs/drive', jobDoc('drive'));
    const r = await fetch(`${api.base}/v1/jobs/drive/runs`, { method: 'POST', headers: auth(admin.token) });
    assert.equal(r.status, 202);
    const line = api.logs.find((e) => e.event === 'api.write');
    assert.deepEqual(line, { event: 'api.write', key: 'k-admin', route: 'POST /v1/jobs/{name}/runs', resource: 'drive' });
    assert.ok(!JSON.stringify(api.logs).includes(admin.token));
  });

  it('a failure inside the store is a 500 with a generic message; the detail goes to the log only', async () => {
    const api = await up();
    api.mem.store.list = async () => {
      throw new Error('relation "acme_secret_table" does not exist');
    };
    const r = await fetch(`${api.base}/v1/jobs`, { headers: auth(admin.token) });
    assert.equal(r.status, 500);
    const body = (await r.json()) as { error: { code: string; message: string } };
    assert.deepEqual(body.error, { code: 'internal', message: 'internal error' });
    assert.ok(api.logs.some((e) => e.event === 'api.error' && String(e.message).includes('acme_secret_table')));
  });

  it('a minted key has the documented shape, and only its hash is stored', () => {
    const k = mintKey();
    assert.match(k.token, /^orb_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(k.token.split('_')[1], k.prefix);
    assert.equal(k.hash, sha(k.token));
    assert.notEqual(mintKey().token, k.token);
  });
});

describe('apply (P8.3 D2, D3, D4)', () => {
  const admin = mintKey();
  const keys = [{ token: admin.token, row: { id: 'k-admin', tenant_id: 't-acme', hash: admin.hash, scopes: ['admin'] } }];
  const running: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const r of running) await r.close();
  });

  async function up() {
    const mem = memoryStore(keys);
    const s = await start(controlApi({ store: mem.store, ready: async () => {}, log: () => {}, ring: testRing }));
    running.push(s);
    return { ...s, mem };
  }

  const jobsDoc = (interval: string) => ({
    kind: 'Job',
    name: 'workspaces',
    spec: { interval, source: { connection: 'app_db', table: 'public.workspaces', key: ['id'] }, target: { connection: 'cosmos_prod' } },
  });
  const apply = (api: { base: string }, documents: unknown[], query = '') =>
    fetch(`${api.base}/v1/apply${query}`, json(admin.token, { documents }));
  const json = (token: string, body: unknown) => ({
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  it('creates a document, leaves the same one unchanged, and names the fields a change moves', async () => {
    const api = await up();
    const first = (await (await apply(api, [jobsDoc('30m')])).json()) as { results: unknown[] };
    assert.deepEqual(first.results, [{ kind: 'Job', name: 'workspaces', action: 'create' }]);

    // Key order does not count as a change (the canonical form, D4).
    const reordered = { spec: jobsDoc('30m').spec, name: 'workspaces', kind: 'Job' };
    assert.equal(((await (await apply(api, [reordered])).json()) as { results: { action: string }[] }).results[0]?.action, 'unchanged');

    const moved = (await (await apply(api, [jobsDoc('1h')])).json()) as { results: { action: string; changes: unknown[] }[] };
    assert.equal(moved.results[0]?.action, 'update');
    assert.deepEqual(moved.results[0]?.changes, [{ path: 'spec.interval', from: '30m', to: '1h' }]);
  });

  it('a dry run plans the same actions and writes nothing', async () => {
    const api = await up();
    const r = (await (await apply(api, [jobsDoc('30m')], '?dry_run=true')).json()) as { dry_run: boolean; results: { action: string }[] };
    assert.equal(r.dry_run, true);
    assert.equal(r.results[0]?.action, 'create');
    assert.equal(api.mem.docs.size, 0);
    assert.equal(api.mem.calls.some((c) => c.method === 'putDocument'), false);
  });

  it('refuses an *_env field and names the secret that replaces it, and writes nothing', async () => {
    const api = await up();
    const bad = { kind: 'Connection', name: 'app_db', role: 'source', spec: { type: 'postgres', dsn_env: 'SOURCE_DATABASE_URL' } };
    const r = await apply(api, [bad]);
    assert.equal(r.status, 422);
    const message = ((await r.json()) as { error: { message: string } }).error.message;
    assert.match(message, /spec\.dsn_env/);
    assert.match(message, /dsn: \{ secret: source_database_url \}/);
    assert.match(message, /--from-env SOURCE_DATABASE_URL/);
    assert.equal(api.mem.docs.size, 0);
  });

  it('refuses an invalid document with the field path, and a name given twice', async () => {
    const api = await up();
    const r = await apply(api, [{ kind: 'Job', name: 'j', spec: { schedule: '* * *', source: { connection: 'a' }, target: { connection: 'b' } } }]);
    assert.equal(r.status, 422);
    const message = ((await r.json()) as { error: { message: string } }).error.message;
    assert.match(message, /spec\.schedule/);
    const twice = await apply(api, [jobsDoc('30m'), jobsDoc('1h')]);
    assert.equal(twice.status, 422);
    assert.match(((await twice.json()) as { error: { message: string } }).error.message, /Job\/workspaces is given more than once/);
  });

});

describe('secrets (P8.4 D2, D3)', () => {
  const admin = mintKey();
  const keys = [{ token: admin.token, row: { id: 'k-admin', tenant_id: 't-acme', hash: admin.hash, scopes: ['admin'] } }];
  const running: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const r of running) await r.close();
  });

  async function up(ring: () => Ring = testRing) {
    const mem = memoryStore(keys);
    const s = await start(controlApi({ store: mem.store, ready: async () => {}, log: () => {}, ring }));
    running.push(s);
    return { ...s, mem };
  }
  const put = (api: { base: string }, name: string, value: string) =>
    fetch(`${api.base}/v1/secrets/${name}`, {
      method: 'PUT',
      headers: { ...auth(admin.token), 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    });

  it('a secret is stored sealed: the blob holds no plaintext, and only the tenant and name can open it', async () => {
    const api = await up();
    const r = await put(api, 'cosmos_key', 's3cret-value');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { name: 'cosmos_key', key_id: 'k1' });
    const row = api.mem.secrets.get('t-acme/cosmos_key');
    assert.ok(row);
    assert.ok(!row.blob.toString('latin1').includes('s3cret-value'));
    assert.equal(openSecret(testRing().all, 't-acme', 'cosmos_key', row.blob), 's3cret-value');
    assert.throws(() => openSecret(testRing().all, 't-acme', 'other_name', row.blob), 'a blob moved to another name does not open');
    assert.throws(() => openSecret(testRing().all, 't-globex', 'cosmos_key', row.blob), 'nor under another tenant');
  });

  it('the list names secrets and times, never a value; a delete removes the row', async () => {
    const api = await up();
    await put(api, 'cosmos_key', 's3cret-value');
    const list = await fetch(`${api.base}/v1/secrets`, { headers: auth(admin.token) });
    const text = await list.text();
    assert.ok(text.includes('cosmos_key'));
    assert.ok(!text.includes('s3cret-value'));
    assert.equal((await fetch(`${api.base}/v1/secrets/cosmos_key`, { method: 'DELETE', headers: auth(admin.token) })).status, 200);
    assert.equal((await fetch(`${api.base}/v1/secrets/cosmos_key`, { method: 'DELETE', headers: auth(admin.token) })).status, 404);
  });

  it('with no key ring the write is a 503 that names the variable, never a value', async () => {
    const api = await up(() => {
      throw new OrbitError('config', 'ORBIT_TOKEN_KEYS is not set; create a key with: openssl rand -base64 32');
    });
    const r = await put(api, 'cosmos_key', 's3cret-value');
    assert.equal(r.status, 503);
    const text = await r.text();
    assert.match(text, /ORBIT_TOKEN_KEYS/);
    assert.ok(!text.includes('s3cret-value'));
    assert.equal(api.mem.secrets.size, 0);
  });

  it('an empty value is a 422', async () => {
    const api = await up();
    assert.equal((await put(api, 'cosmos_key', '')).status, 422);
  });
});

// ---- the same API against Postgres (P8.1, P8.2)

const dsn = process.env.ORBIT_SERVICE_TEST_DSN;

describe('the control API against Postgres (P8.1, P8.2)', { skip: dsn ? false : 'set ORBIT_SERVICE_TEST_DSN to run' }, () => {
  const clients: Client[] = [];
  const schemas: string[] = [];
  const servers: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    try {
      for (const s of schemas) await admin.query(`drop schema if exists "${s}" cascade`);
    } finally {
      await admin.end();
      for (const c of clients) await c.end();
    }
  });

  it('bootstraps a tenant, serves its jobs and runs, keeps tenants apart, and revokes a key', async () => {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    clients.push(c);
    const s = `orbit_test_${randomBytes(6).toString('hex')}`;
    schemas.push(s);
    await migrateClient(c, s);
    const store = serviceStore(c, s);

    const acme = await bootstrap(store, 'acme');
    const globex = await bootstrap(store, 'globex');
    const acmeId = (await store.keyByPrefix(acme.split('_')[1] ?? ''))?.tenant_id;
    assert.ok(acmeId);
    await store.putDocument(acmeId, jobDoc('drive', { source: { connection: 'drive_main' }, target: { connection: 'cosmos_prod' } }));
    const runId = await store.startRun(acmeId, 'drive');
    await store.addRunEvents(acmeId, runId, [{ event: 'batch', rows: 2 }]);

    const server = controlApi({ store, ready: async () => {}, log: () => {}, ring: testRing });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    servers.push({ close: () => new Promise<void>((ok) => server.close(() => ok())) });

    const jobs = (await (await fetch(`${base}/v1/jobs`, { headers: auth(acme) })).json()) as { items: Record<string, unknown>[] };
    assert.equal(jobs.items.length, 1);
    assert.equal(jobs.items[0]?.name, 'drive');
    assert.equal('tenant_id' in (jobs.items[0] ?? {}), false, 'a response never carries a tenant id');

    assert.equal((await fetch(`${base}/v1/jobs/drive`, { headers: auth(globex) })).status, 404, 'the other tenant cannot read the job');
    assert.equal((await fetch(`${base}/v1/jobs/drive/runs`, { method: 'POST', headers: auth(globex) })).status, 404);

    assert.equal((await fetch(`${base}/v1/jobs/drive/runs`, { method: 'POST', headers: auth(acme) })).status, 202);
    const runs = (await (await fetch(`${base}/v1/runs?job=drive`, { headers: auth(acme) })).json()) as { items: { id: string }[] };
    assert.equal(runs.items[0]?.id, runId);
    const events = (await (await fetch(`${base}/v1/runs/${runId}/events`, { headers: auth(acme) })).json()) as { items: unknown[] };
    assert.equal(events.items.length, 1);
    assert.equal((await fetch(`${base}/v1/runs/${runId}/events`, { headers: auth(globex) })).status, 404);

    assert.equal((await fetch(`${base}/v1/jobs/drive`, { method: 'DELETE', headers: auth(acme) })).status, 200);
    assert.equal((await fetch(`${base}/v1/jobs/drive`, { headers: auth(acme) })).status, 404);

    await c.query(`update "${s}".api_keys set revoked_at = now() where prefix = $1`, [acme.split('_')[1]]);
    assert.equal((await fetch(`${base}/v1/jobs`, { headers: auth(acme) })).status, 401, 'a revoked key is refused');
  });
});
