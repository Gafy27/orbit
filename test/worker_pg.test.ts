import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { sourceCollection } from '../src/contract.ts';
import { readDocuments } from '../src/manifest.ts';
import { sealSecret } from '../src/secrets.ts';
import { type ServiceStore, serviceStore } from '../src/service_pg.ts';
import type { Source } from '../src/source.ts';
import { migrateClient } from '../src/vault_pg.ts';
import { runWorker, type WorkerDeps } from '../src/worker.ts';
import { testKey } from './support/api.ts';

// P8.6 against a real Postgres. The destination is the Cosmos connector with a stubbed fetch, and the source is a fake that yields
// fixed pages. Everything else is production code: the claim, the lease, the run loop, the checkpoint, the run record and its events.
//   ORBIT_SERVICE_TEST_DSN=postgres://user:pass@127.0.0.1:5432/db node --test test/worker_pg.test.ts
// Each test uses its own schema, dropped afterwards.

const dsn = process.env.ORBIT_SERVICE_TEST_DSN;
const SECRET_DSN = 'postgres://reader:hunter2@db.internal/orders';
const upsert = {
  kind: 'operational',
  write_mode: 'upsert',
  key: ['id'],
  columns: [{ name: 'id', type: 'text' }],
  schema_revision: 1,
  limits: { max_body_rows: 1000 },
};
const TOKEN_KEYS = JSON.stringify([{ kid: testKey.kid, key: testKey.key.toString('base64') }]);

type Page = { rows: Record<string, unknown>[]; cursor: number };
type Row = { next_run_at: Date | null; failure_count: number; lease_holder: string | null };

describe('the worker against Postgres (P8.6)', { skip: dsn ? false : 'set ORBIT_SERVICE_TEST_DSN to run' }, () => {
  const clients: Client[] = [];
  const pools: Pool[] = [];
  const schemas: string[] = [];

  after(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    try {
      for (const s of schemas) await admin.query(`drop schema if exists "${s}" cascade`);
    } finally {
      await admin.end();
      for (const c of clients) await c.end().catch(() => undefined);
    }
  });

  // A fresh, migrated schema with its own client and store.
  async function fresh() {
    const s = `orbit_worker_${randomBytes(6).toString('hex')}`;
    schemas.push(s);
    const c = new Client({ connectionString: dsn });
    await c.connect();
    clients.push(c);
    await migrateClient(c, s);
    return { c, s, store: serviceStore(c, s) };
  }

  // A pool for one worker or one concurrent caller. `runWorker` ends the pool it is given, so each worker gets its own.
  const poolOf = (): Pool => {
    const p = new Pool({ connectionString: dsn, max: 3 });
    pools.push(p);
    return p;
  };

  // The environment a worker reads, with short timings so a test does not wait on the defaults.
  const envFor = (s: string, over: Record<string, string> = {}): Record<string, string> => ({
    ORBIT_DATABASE_URL: dsn ?? '',
    ORBIT_DATABASE_CA_FILE: 'unused by the tests: their pool is the plain one',
    ORBIT_DATABASE_SCHEMA: s,
    ORBIT_TOKEN_KEYS: TOKEN_KEYS,
    ORBIT_WORKER_POLL_MS: '100',
    ORBIT_WORKER_JITTER: '0',
    ORBIT_WORKER_RENEW_MS: '200',
    ORBIT_WORKER_LEASE_MS: '1000',
    ORBIT_WORKER_STOP_MS: '5000',
    ...over,
  });

  // A tenant with a Postgres source (its DSN a secret), a Cosmos destination (its token a secret), and one job named `orders`.
  async function tenantWith(store: ServiceStore, name: string, spec: Record<string, unknown>): Promise<string> {
    const tenant = await store.createTenant(name);
    const docs = readDocuments([
      { kind: 'Connection', name: 'orders_src', role: 'source', spec: { type: 'postgres', dsn: { secret: 'pg_dsn' }, table: 'orders', key: ['id'] } },
      { kind: 'Connection', name: 'warehouse', role: 'destination', spec: { type: 'cosmos', base_url: 'https://cosmos.example', org: 'acme', table: 'rows', token: { secret: 'cosmos_key' } } },
      { kind: 'Job', name: 'orders', spec: { source: { connection: 'orders_src' }, target: { connection: 'warehouse' }, ...spec } },
    ]);
    assert.deepEqual(docs.problems, []);
    for (const d of docs.docs) await store.putDocument(tenant, d);
    await store.putSecret(tenant, 'pg_dsn', testKey.kid, sealSecret(testKey, tenant, 'pg_dsn', SECRET_DSN));
    await store.putSecret(tenant, 'cosmos_key', testKey.kid, sealSecret(testKey, tenant, 'cosmos_key', 'cosmos-token-value'));
    return tenant;
  }

  const jobRow = async (c: Client, s: string, name = 'orders'): Promise<Row> =>
    (await c.query<Row>(`select next_run_at, failure_count, lease_holder from "${s}".jobs where name = $1`, [name])).rows[0] as Row;

  // Cosmos answers /describe with an upsert table and accepts every write. The bodies are kept, so a test sees what was sent.
  const cosmos = (writes: unknown[][]): typeof fetch =>
    (async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify(upsert), { status: 200 });
      writes.push(JSON.parse(String(init?.body)) as unknown[]);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

  // A source that yields its pages in order. A resumed run skips the pages its checkpoint covers. `between(n)` runs after page n is
  // processed and before the next is read, so a test can stop the run or take the lease there.
  const pagesSource = (pages: Page[], between: (n: number) => void | Promise<void> = () => undefined, fail?: Error): Source => ({
    catalog: () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })],
    async *batches(after) {
      if (fail) throw fail;
      const done = (after as { page?: number } | null)?.page ?? 0;
      for (const p of pages.filter((x) => x.cursor > done)) {
        yield { rows: p.rows, refs: p.rows.map((r) => `row ${String(r.id)}`), cursorAfter: { page: p.cursor } };
        await between(p.cursor);
      }
    },
  });

  // Runs a worker until its stop is asked. A watchdog asks after 15 s in any case, so a test that is wrong ends instead of hanging.
  type Deps = Omit<WorkerDeps, 'stop'> & { stop: AbortController };
  async function worker(env: Record<string, string>, deps: Deps): Promise<number> {
    const watchdog = setTimeout(() => deps.stop.abort(), 15_000);
    try {
      return await runWorker(env, { ...deps, stop: deps.stop.signal });
    } finally {
      clearTimeout(watchdog);
    }
  }

  const rowsOf = (...ids: string[]) => ids.map((id) => ({ id, name: `name ${id}` }));

  it('a due job runs once: its run is recorded with its events, and its checkpoint and next due time move (P8.1 D4, D5, P8.6 D1, D2)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const writes: unknown[][] = [];
    const logged: Record<string, unknown>[] = [];
    const stop = new AbortController();
    const exit = await worker(envFor(s), {
      log: (e) => {
        logged.push(e);
        if (e.event === 'summary') stop.abort(); // the summary is the last line of a run: the worker has written it and will finish
      },
      stop,
      pool: poolOf(),
      fetch: cosmos(writes),
      holder: 'w1',
      openSource: () => pagesSource([{ rows: rowsOf('1', '2'), cursor: 1 }]),
    });

    assert.equal(exit, 0);
    const [run] = await store.listRuns(tenant, { job: 'orders', limit: 5 });
    assert.equal(run?.status, 'succeeded');
    assert.equal(run?.exit_code, 0);
    assert.equal((run?.summary as { rows_sent?: number }).rows_sent, 2);
    assert.deepEqual(writes.map((w) => w.length), [2]);
    assert.deepEqual(await store.loadCheckpoint(tenant, 'orders'), { page: 1 });
    const events = await store.runEvents(tenant, run?.id ?? '');
    assert.ok(events.some((e) => (e.event as { event?: string }).event === 'summary'), 'the summary line is stored as a run event');
    assert.ok(logged.some((e) => e.event === 'batch' && e.run_id === run?.id), 'every line carries its run id');

    const row = await jobRow(c, s);
    assert.ok(row.next_run_at !== null && row.next_run_at > new Date(), 'the next window is in the future');
    assert.equal(row.failure_count, 0);
    assert.equal(row.lease_holder, null, 'the lease is given back when the run ends');
  });

  it('a failing run is recorded as failed, its secret never reaches a log line or a run event, and the job waits out its backoff (P5.2 D2, P8.4 D3)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const logged: Record<string, unknown>[] = [];
    const stop = new AbortController();
    await worker(envFor(s, { ORBIT_WORKER_BACKOFF_MIN_MS: '60000' }), {
      log: (e) => {
        logged.push(e);
        if (e.event === 'summary') stop.abort();
      },
      stop,
      pool: poolOf(),
      fetch: cosmos([]),
      holder: 'w1',
      openSource: () => pagesSource([], undefined, new Error(`cannot connect to ${SECRET_DSN}`)),
    });

    const [run] = await store.listRuns(tenant, { job: 'orders', limit: 5 });
    assert.equal(run?.status, 'failed');
    assert.equal(run?.failure_class, 'source');
    const row = await jobRow(c, s);
    assert.equal(row.failure_count, 1);
    assert.ok(row.next_run_at !== null && row.next_run_at.getTime() >= Date.now() + 50_000, 'the retry waits about a minute');

    const events = JSON.stringify(await store.runEvents(tenant, run?.id ?? ''));
    assert.ok(!events.includes('hunter2'), 'the stored events do not contain the secret');
    assert.ok(events.includes('[redacted]'));
    assert.ok(!JSON.stringify(logged).includes('hunter2'), 'the log lines do not contain the secret');
  });

  it('a job with no schedule is never due by the clock, and a run asked for by hand is queued and claimed once (P8.2 D1, P8.6 D1)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', {});
    assert.equal((await jobRow(c, s)).next_run_at, null);
    assert.deepEqual(await store.claimJobs('w1', 5, 60_000), []);

    assert.equal(await store.requestRun(tenant, 'orders'), true);
    assert.equal(await store.requestRun(tenant, 'nope'), false, 'a request for a job that does not exist is refused');
    const [queued] = (await c.query<{ id: string }>(`select id from "${s}".runs where status = 'queued'`)).rows;
    const [claim, ...more] = await store.claimJobs('w1', 5, 60_000);
    assert.equal(more.length, 0);
    assert.equal(claim?.run_id, queued?.id, 'the queued run is the one claimed');
    assert.equal(claim?.due, null, 'a manual run has no due time');
    assert.equal((await store.getRun(tenant, claim?.run_id ?? ''))?.status, 'running');
    assert.deepEqual(await store.claimJobs('w2', 5, 60_000), [], 'the job is leased, so another worker takes nothing');
  });

  it('one lease per job: a second worker takes nothing, and a lease that runs out is taken over, abandoning the old run (P8.6 D1, D2)', async () => {
    const { store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const [first] = await store.claimJobs('w1', 5, 300);
    assert.ok(first);
    assert.deepEqual(await store.claimJobs('w2', 5, 300), []);

    await delay(400); // the lease of 300 ms has run out
    const [second] = await store.claimJobs('w2', 5, 60_000);
    assert.equal(second?.job, 'orders', 'the expired job is claimable again');
    assert.equal((await store.getRun(tenant, first?.run_id ?? ''))?.status, 'abandoned');
    assert.equal((await store.getRun(tenant, second?.run_id ?? ''))?.status, 'running');
  });

  it('only the holder of a lease renews it, writes its checkpoint, or gives it back (P8.6 D2)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const [claim] = await store.claimJobs('w1', 5, 60_000);
    assert.ok(claim);

    assert.equal(await store.renewLease(tenant, 'orders', 'w1', 60_000), true);
    assert.equal(await store.renewLease(tenant, 'orders', 'w2', 60_000), false);
    assert.equal(await store.saveCheckpoint(tenant, 'orders', 'w2', { page: 1 }), false);
    assert.equal(await store.loadCheckpoint(tenant, 'orders'), null, 'a stranger writes no checkpoint');
    assert.equal(await store.releaseJob(tenant, 'orders', 'w2', { next_run_at: null, failure_count: 5 }), false);

    const later = new Date('2030-01-01T00:00:00Z');
    assert.equal(await store.releaseJob(tenant, 'orders', 'w1', { next_run_at: later, failure_count: 2 }), true);
    const row = await jobRow(c, s);
    assert.equal(row.next_run_at?.toISOString(), later.toISOString());
    assert.equal(row.failure_count, 2);
    assert.equal(row.lease_holder, null);
    assert.equal(await store.releaseJob(tenant, 'orders', 'w1'), false, 'a second release finds no lease');
  });

  it('two workers claiming at once take different jobs (P8.6 D1)', async () => {
    const { store, s } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    for (const name of ['j2', 'j3']) {
      const [d] = readDocuments([{ kind: 'Job', name, spec: { interval: '1h', source: { connection: 'orders_src' }, target: { connection: 'warehouse' } } }]).docs;
      assert.ok(d);
      await store.putDocument(tenant, d);
    }
    // Two pools, so the two claims really run on two connections at once.
    const a = serviceStore(poolOf(), s);
    const b = serviceStore(poolOf(), s);
    const [x, y] = await Promise.all([a.claimJobs('w1', 2, 60_000), b.claimJobs('w2', 2, 60_000)]);
    const names = [...x, ...y].map((j) => j.job);
    assert.equal(names.length, 3, 'all three due jobs are claimed');
    assert.equal(new Set(names).size, 3, 'and none of them twice');
  });

  it('a stop ends a run at its next batch: the run is abandoned, the checkpoint keeps the last saved batch, and the job is due again (P5.2 D3, P8.6 D6)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const writes: unknown[][] = [];
    const stop = new AbortController();
    await worker(envFor(s), {
      log: () => undefined,
      stop,
      pool: poolOf(),
      fetch: cosmos(writes),
      holder: 'w1',
      openSource: () =>
        pagesSource(
          [
            { rows: rowsOf('1'), cursor: 1 },
            { rows: rowsOf('2'), cursor: 2 },
          ],
          (n) => {
            if (n === 1) stop.abort(); // asked after batch 1 is saved; batch 2 must not start
          },
        ),
    });

    const [run] = await store.listRuns(tenant, { job: 'orders', limit: 5 });
    assert.equal(run?.status, 'abandoned');
    assert.equal(writes.length, 1, 'batch 2 was never sent');
    assert.deepEqual(await store.loadCheckpoint(tenant, 'orders'), { page: 1 });
    const row = await jobRow(c, s);
    assert.ok(row.next_run_at !== null && row.next_run_at <= new Date(), 'the job is still due');
    assert.equal(row.lease_holder, null);
  });

  it('a worker whose lease is taken over mid-run stops before its checkpoint moves, and leaves the new holder alone (P8.6 D2)', async () => {
    const { c, s, store } = await fresh();
    const tenant = await tenantWith(store, 'acme', { interval: '1h' });
    const logged: Record<string, unknown>[] = [];
    const stop = new AbortController();
    await worker(envFor(s), {
      log: (e) => {
        logged.push(e);
        if (e.event === 'summary') stop.abort();
      },
      stop,
      pool: poolOf(),
      fetch: cosmos([]),
      holder: 'w1',
      openSource: () =>
        pagesSource(
          [
            { rows: rowsOf('1'), cursor: 1 },
            { rows: rowsOf('2'), cursor: 2 },
          ],
          async (n) => {
            if (n === 1) await c.query(`update "${s}".jobs set lease_holder = 'intruder' where name = 'orders'`);
          },
        ),
    });

    const [run] = await store.listRuns(tenant, { job: 'orders', limit: 5 });
    assert.equal(run?.status, 'abandoned');
    assert.deepEqual(await store.loadCheckpoint(tenant, 'orders'), { page: 1 }, 'batch 2 was not checkpointed');
    assert.equal((await jobRow(c, s)).lease_holder, 'intruder', 'the new holder keeps the job');
    assert.ok(logged.some((e) => e.event === 'warning' && String(e.message).includes('taken over')));
  });

  it('a claim that keeps failing ends the worker with exit 1, so the platform replaces it (P8.6 D6)', async () => {
    const { store, s } = await fresh();
    await tenantWith(store, 'acme', { interval: '1h' });
    const broken: ServiceStore = { ...store, claimJobs: async () => Promise.reject(new Error('connection reset')) };
    const exit = await worker(envFor(s, { ORBIT_WORKER_CLAIM_FAILURE_MS: '0' }), {
      log: () => undefined,
      stop: new AbortController(),
      pool: poolOf(),
      store: broken,
      fetch: cosmos([]),
    });
    assert.equal(exit, 1);
  });
});
