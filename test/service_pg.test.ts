import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { Client } from 'pg';
import { z } from 'zod';
import { OrbitError } from '../src/error.ts';
import { type Document, documentSchema } from '../src/manifest.ts';
import { serviceStore } from '../src/service_pg.ts';
import { checkAtLeast, migrateClient, SCHEMA_VERSION } from '../src/vault_pg.ts';

// P8.1. These need a Postgres the test may create schemas in, without TLS (a local server):
//   ORBIT_SERVICE_TEST_DSN=postgres://user:pass@127.0.0.1:5432/db node --test test/service_pg.test.ts
// Each test uses its own schema, dropped afterwards, so the orbit schema is never touched.
const dsn = process.env.ORBIT_SERVICE_TEST_DSN;
const where = (w: string) => (e: unknown) => e instanceof OrbitError && e.where === w;
const checkViolation = (e: unknown) => (e as { code?: string }).code === '23514';
// A valid job document, with the manifest's defaults filled in.
const job = (name: string, spec: Record<string, unknown>): Document => documentSchema.parse({ kind: 'Job', name, spec }) as Document;

describe('the service tables (P8.1)', { skip: dsn ? false : 'set ORBIT_SERVICE_TEST_DSN to run' }, () => {
  const open: Client[] = [];
  const schemas: string[] = [];

  // A fresh schema on its own connection.
  const fresh = async (): Promise<{ c: Client; s: string }> => {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    open.push(c);
    const s = `orbit_test_${randomBytes(6).toString('hex')}`;
    schemas.push(s);
    return { c, s };
  };

  after(async () => {
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    try {
      for (const s of schemas) await admin.query(`drop schema if exists "${s}" cascade`);
    } finally {
      await admin.end();
      for (const c of open) await c.end();
    }
  });

  it('migrates a fresh schema to the current version, and a second run changes nothing', async () => {
    const { c, s } = await fresh();
    assert.equal(await migrateClient(c, s), SCHEMA_VERSION);
    assert.equal(await migrateClient(c, s), SCHEMA_VERSION);
    await checkAtLeast(c, s);
  });

  it('the P8.7 step keeps an existing account private to its member, drops the broker mode, and refuses a shared account with a member owner', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s, 5);
    await c.query(
      `insert into "${s}".accounts (id, tenant_id, integration, owner, subject_id, subject_label, status, key_id, token_blob, version)
       select 'acct_old2', id, 'google', 'user_2', 'sub_2', 'c@example.com', 'active', 'k1', $1, 1 from "${s}".tenants where name = 'operator'`,
      [Buffer.alloc(40)],
    );
    await c.query(
      `insert into "${s}".integrations (tenant_id, name, provider, mode, client_id, client_secret)
       select id, 'google', 'google', 'native', 'client-1', 'google_secret' from "${s}".tenants where name = 'operator'`,
    );
    await migrateClient(c, s);

    const acct = await c.query(`select owner, visibility, connected_by from "${s}".accounts where id = 'acct_old2'`);
    assert.deepEqual(acct.rows, [{ owner: 'user_2', visibility: 'member', connected_by: 'user_2' }]);
    const integ = await c.query(`select allow_tenant_shared from "${s}".integrations where name = 'google'`);
    assert.deepEqual(integ.rows, [{ allow_tenant_shared: false }]);
    await assert.rejects(
      c.query(
        `insert into "${s}".accounts (id, tenant_id, integration, owner, visibility, subject_id, subject_label, status, key_id, token_blob, version)
         select 'acct_bad', id, 'google', 'user_3', 'tenant', 'sub_3', 'd', 'active', 'k1', $1, 1 from "${s}".tenants where name = 'operator'`,
        [Buffer.alloc(40)],
      ),
      checkViolation,
    );
  });

  it('the service refuses an older schema and accepts a newer one; a newer schema is never downgraded (P8.1 D6)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s, 2);
    await assert.rejects(checkAtLeast(c, s), where('config'));
    await migrateClient(c, s);
    await c.query(`update "${s}".schema_version set version = $1`, [SCHEMA_VERSION + 1]);
    await checkAtLeast(c, s);
    await assert.rejects(migrateClient(c, s), where('config'));
  });

  it('an upgrade keeps existing vault rows under the operator tenant, and two tenants may share an owner (P8.1 D1)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s, 2);
    await c.query(
      `insert into "${s}".accounts (id, integration, owner, subject_id, subject_label, status, key_id, token_blob, version)
       values ('acct_old1', 'google', 'user_1', 'sub_1', 'a@example.com', 'active', 'k1', $1, 1)`,
      [Buffer.alloc(40)],
    );
    await migrateClient(c, s);

    const { rows } = await c.query(`select t.name from "${s}".accounts a join "${s}".tenants t on t.id = a.tenant_id`);
    assert.deepEqual(rows, [{ name: 'operator' }]);

    const cosmos = await serviceStore(c, s).createTenant('cosmos');
    await c.query(
      `insert into "${s}".accounts (id, tenant_id, integration, owner, subject_id, subject_label, status, key_id, token_blob, version)
       values ('acct_new1', $1, 'google', 'user_1', 'sub_1', 'b@example.com', 'active', 'k1', $2, 1)`,
      [cosmos, Buffer.alloc(40)],
    );
  });

  it('every service call is limited to its tenant: another tenant sees nothing and changes nothing (P8.1 D3)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const store = serviceStore(c, s);
    const a = await store.createTenant('acme');
    const b = await store.createTenant('globex');

    await store.putDocument(a, job('drive', { source: { connection: 'drive_main' }, target: { connection: 'cosmos_prod' } }));
    assert.notEqual(await store.get('jobs', a, 'drive'), null);
    assert.equal(await store.get('jobs', b, 'drive'), null);
    assert.equal(await store.remove('jobs', b, 'drive'), false);
    assert.notEqual(await store.get('jobs', a, 'drive'), null);

    await c.query(`update "${s}".jobs set lease_holder = 'w1' where name = 'drive'`); // P8.6 D2: only the holder writes a checkpoint
    assert.equal(await store.saveCheckpoint(a, 'drive', 'w2', { after: 'x' }), false);
    assert.equal(await store.saveCheckpoint(a, 'drive', 'w1', { after: 'x' }), true);
    assert.equal(await store.loadCheckpoint(b, 'drive'), null);
    await store.resetCheckpoints(b, 'drive');
    assert.deepEqual(await store.loadCheckpoint(a, 'drive'), { after: 'x' });

    const run = await store.startRun(a, 'drive');
    assert.equal(await store.getRun(b, run), null);
    await assert.rejects(store.addRunEvents(b, run, [{ event: 'row' }]), where('state'));
    await assert.rejects(
      store.finishRun(b, run, { status: 'succeeded', exit_code: 0, summary: {} }),
      where('state'),
    );
    assert.deepEqual(await store.runEvents(b, run), []);
  });

  it('a job names its source and target as connections; inline blocks and bad names are refused (P8.1 D2)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const store = serviceStore(c, s);
    const a = await store.createTenant('acme');
    const inline = { source: { type: 'postgres', dsn_env: 'X' }, target: { connection: 'cosmos_prod' } };
    assert.throws(() => documentSchema.parse({ kind: 'Job', name: 'j', spec: inline }), z.ZodError);
    assert.throws(() => documentSchema.parse({ kind: 'Job', name: 'bad name', spec: { source: { connection: 'x' }, target: { connection: 'y' } } }), z.ZodError);
    // The rest of the spec is the connector's own, so it passes through.
    await store.putDocument(a, job('j', { source: { connection: 'pg', table: 'orders' }, target: { connection: 'cosmos_prod' }, batch_size: 500 }));
    const stored = await store.get('jobs', a, 'j');
    assert.equal(stored?.kind, 'Job');
    assert.equal((stored?.spec as { batch_size: number }).batch_size, 500);
    const row = await c.query(`select spec_hash from "${s}".jobs where name = 'j'`);
    assert.match(String(row.rows[0]?.spec_hash), /^[0-9a-f]{64}$/);
  });

  it('apply writes each kind to its own columns, reads back the same document, and a secret is one sealed row (P8.3 D2, P8.4 D2)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const store = serviceStore(c, s);
    const a = await store.createTenant('acme');
    const conn = documentSchema.parse({
      kind: 'Connection',
      name: 'cosmos_prod',
      role: 'destination',
      spec: { type: 'cosmos', base_url: 'https://cosmos.example.com', org: 'acme', token: { secret: 'cosmos_key' } },
    });
    const integ = documentSchema.parse({
      kind: 'Integration',
      name: 'google_main',
      spec: { provider: 'google', client_id: 'x.apps', client_secret: { secret: 'google_client' }, scopes: ['a'], redirect_uris: ['https://app.example.com/cb'] },
    });
    await store.putDocument(a, conn);
    await store.putDocument(a, integ);
    await store.putDocument(a, job('workspaces', { interval: '30m', source: { connection: 'app_db' }, target: { connection: 'cosmos_prod' } }));
    assert.deepEqual(await store.get('connections', a, 'cosmos_prod'), conn);
    assert.deepEqual(await store.get('integrations', a, 'google_main'), integ);
    assert.deepEqual((await store.list('jobs', a, 10)).map((d) => d.name), ['workspaces']);

    // A second apply of the same name replaces the spec in place: one row.
    await store.putDocument(a, documentSchema.parse({ ...conn, spec: { ...conn.spec, org: 'globex' } }));
    assert.equal((((await store.get('connections', a, 'cosmos_prod'))?.spec) as Record<string, unknown>).org, 'globex');
    assert.equal((await store.list('connections', a, 10)).length, 1);

    await store.putSecret(a, 'cosmos_key', 'k1', Buffer.alloc(40, 1));
    await store.putSecret(a, 'cosmos_key', 'k2', Buffer.alloc(40, 2));
    const names = await store.listSecrets(a);
    assert.deepEqual(names.map((n) => [n.name, n.key_id]), [['cosmos_key', 'k2']]);
    assert.equal(await store.remove('secrets', a, 'cosmos_key'), true);
    assert.deepEqual(await store.listSecrets(a), []);
  });

  it('the database refuses a value its zod list does not allow (one list per value)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const a = await serviceStore(c, s).createTenant('acme');
    await assert.rejects(
      c.query(`insert into "${s}".runs (tenant_id, job_name, status) values ($1, 'j', 'nope')`, [a]),
      checkViolation,
    );
    await assert.rejects(
      c.query(`insert into "${s}".api_keys (tenant_id, name, prefix, hash, scopes) values ($1, 'k', 'p1', 'h', '{root}')`, [a]),
      checkViolation,
    );
  });

  it('a checkpoint is one row per job and collection: save overwrites, reset removes it (P8.1 D4)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const store = serviceStore(c, s);
    const a = await store.createTenant('acme');
    await store.putDocument(a, job('drive', { source: { connection: 'drive_main' }, target: { connection: 'cosmos_prod' } }));
    await c.query(`update "${s}".jobs set lease_holder = 'w1'`);
    await store.saveCheckpoint(a, 'drive', 'w1', { page: 1 });
    await store.saveCheckpoint(a, 'drive', 'w1', { page: 2 });
    await store.saveCheckpoint(a, 'drive', 'w1', { page: 9 }, 'files');
    assert.deepEqual(await store.loadCheckpoint(a, 'drive'), { page: 2 });
    assert.deepEqual(await store.loadCheckpoint(a, 'drive', 'files'), { page: 9 });
    await store.resetCheckpoints(a, 'drive');
    assert.equal(await store.loadCheckpoint(a, 'drive'), null);
    assert.equal(await store.loadCheckpoint(a, 'drive', 'files'), null);
  });

  it('a run keeps its summary and its events in order after a cursor (P8.1 D5)', async () => {
    const { c, s } = await fresh();
    await migrateClient(c, s);
    const store = serviceStore(c, s);
    const a = await store.createTenant('acme');
    const run = await store.startRun(a, 'drive');
    await store.addRunEvents(a, run, [{ event: 'batch', rows: 2 }, { event: 'reject', id: 'r9' }]);
    await store.addRunEvents(a, run, [{ event: 'summary' }]);
    const all = await store.runEvents(a, run);
    assert.deepEqual(
      all.map((x) => x.event),
      [{ event: 'batch', rows: 2 }, { event: 'reject', id: 'r9' }, { event: 'summary' }],
    );
    assert.deepEqual(await store.runEvents(a, run, { after: all[1]?.seq }), [{ seq: all[2]?.seq, event: { event: 'summary' } }]);

    await store.finishRun(a, run, { status: 'failed', exit_code: 1, failure_class: 'destination', summary: { rows_sent: 2 } });
    const row = await store.getRun(a, run);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.exit_code, 1);
    assert.equal(row?.failure_class, 'destination');
    await assert.rejects(store.finishRun(a, run, { status: 'succeeded', exit_code: 0, summary: {} }), where('state'));
  });
});
