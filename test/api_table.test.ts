import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { z } from 'zod';
import type { Job } from '../src/config.ts';
import type { Describe } from '../src/adapters/cosmos/index.ts';
import { openDestination, type Table } from '../src/destination.ts';
import type { Connector, Step } from '../src/connector.ts';
import { checkJob, runJob, type Ctx } from '../src/jobs.ts';
import { flatten } from '../src/records.ts';
import { apiSource, type ApiConfig } from '../src/sources/api.ts';
import type { Batch, Row } from '../src/source.ts';

// P4.2 D2, D3, D4, D5, D8. The fake connector answers one page of records the test chooses; no network is used.

const cfg = { type: 'api', connector: 'fake', token_env: 'TOKEN', settings: {} } as ApiConfig;
const env = { TOKEN: 'token-value' };
const job = (mapping?: Record<string, string>) => ({ name: 'pages', mapping }) as Job;
const noSleep = { sleep: async () => {}, random: () => 0 };
const okFetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;

const fake = (records: Row[], key: [string, ...string[]] = ['id']): Connector => ({
  settings: z.object({}),
  state: z.null(),
  version: 1,
  key,
  pace_ms: 0,
  probe: () => ({ method: 'GET', url: 'https://api.example.test/me', billable: false, repeatable: true }),
  request: () => ({ method: 'GET', url: 'https://api.example.test/items', billable: false, repeatable: true }),
  read: (): Step => ({ records: records.map((row, i) => ({ row, ref: `r${i}` })), state: null, more: false }),
});

const open = (connector: Connector, mapping?: Record<string, string>) =>
  apiSource(job(mapping), cfg, env, { connector, fetch: okFetch, ...noSleep });

async function collect(source: ReturnType<typeof open>): Promise<Batch[]> {
  const out: Batch[] = [];
  for await (const b of source.batches(null)) out.push(b);
  return out;
}

// A /describe answer, as Cosmos sends it on the wire.
const table = (over: Partial<Describe> = {}): Describe =>
  ({
    kind: 'operational',
    write_mode: 'upsert',
    key: ['id'],
    columns: [{ name: 'id', type: 'text' }, { name: 'title', type: 'text' }, { name: 'note', type: 'text' }],
    schema_revision: 1,
    limits: {},
    ...over,
  }) as Describe;

// The table the core sees: the key and columns, with the declaration an upsert table makes (P7.2 D3, D7).
const seen = (d: Describe): Table => ({
  key: d.key,
  columns: d.columns,
  declaration: { accepts: ['records'], sync_modes: ['append_dedup'] },
  max_batch: { rows: 1000, bytes: 1_000_000 },
});

describe('records are flat (P4.2 D3)', () => {
  it('a scalar or an array of scalars is flat; objects, nested arrays and undefined are not', () => {
    const { row, left_out } = flatten({ a: 'x', b: 1, c: true, d: null, e: ['x', 2, null], f: { g: 1 }, h: [[1]], i: undefined });
    assert.deepEqual(row, { a: 'x', b: 1, c: true, d: null, e: ['x', 2, null] });
    assert.equal(left_out, 3);
  });

  it('a value with no flat form is left out of the row and counted in the summary counters', async () => {
    const source = open(fake([{ id: '1', title: 'x', tags: ['a', 'b'], nested: { a: 1 }, deep: [[1]], when: '2026-01-01T00:00:00Z' }]));
    const batches = await collect(source);
    assert.deepEqual(batches[0]?.rows, [{ id: '1', title: 'x', tags: ['a', 'b'], when: '2026-01-01T00:00:00Z' }]);
    assert.equal(source.stats().values_left_out, 2);
  });

  it('a run with only flat values has no values_left_out counter, so its summary is unchanged', async () => {
    const source = open(fake([{ id: '1', title: 'x' }]));
    await collect(source);
    assert.equal('values_left_out' in source.stats(), false);
  });

  it('the source adds no field of its own to a record (P4.2 D5)', async () => {
    const source = open(fake([{ id: '1', title: 'x' }]));
    const [batch] = await collect(source);
    assert.deepEqual(Object.keys(batch?.rows[0] ?? {}).sort(), ['id', 'title']);
  });
});

describe('the table must suit the source (P4.2 D2, D4, D8)', () => {
  it('an upsert table keyed by the connector key, with every mapped column, is accepted', () => {
    assert.equal(open(fake([]), { src: 'title' }).tableProblem?.(seen(table())) ?? null, null);
  });

  // The connector is the one collection; its key is the connector's, and its cursor is its own state (P7.2 D1).
  it('an API source offers its connector as one incremental collection, keyed by the connector (P7.2 D1)', () => {
    assert.deepEqual(open(fake([])).catalog(), [
      { name: 'fake', nature: 'records', sync_modes: ['incremental'], source_defined_cursor: true, default_primary_key: ['id'] },
    ]);
  });

  it('a table key that is not the connector key is refused, and both keys are named (D2)', () => {
    const reason = open(fake([])).tableProblem?.(seen(table({ key: ['sku'] })));
    assert.match(reason ?? '', /\[sku\].*\[id\]/s);
  });

  it('a composite key matches whatever the order of its columns', () => {
    const source = open(fake([], ['a', 'b']));
    const t = seen(table({ key: ['b', 'a'], columns: [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }] }));
    assert.equal(source.tableProblem?.(t) ?? null, null);
  });

  it('a mapped column the table does not have is named and refused (D8)', () => {
    const reason = open(fake([]), { customer_name: 'customer' }).tableProblem?.(seen(table()));
    assert.match(reason ?? '', /customer/);
  });

  it('a table column the job does not map is fine (D8 covers mapped columns only)', () => {
    assert.equal(open(fake([]), { src: 'title' }).tableProblem?.(seen(table())) ?? null, null);
  });
});

// The same rule, read where it takes effect: `orbit check` refuses it, and a run refuses it before any row is sent.
describe('the table rule is read by orbit check and by run start (P4.2 D4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-table-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  const connector = fake([{ id: '1', title: 'x' }]);
  const jobFor = (): Job =>
    ({
      name: 'pages',
      source: cfg,
      target: { type: 'cosmos', base_url: 'http://cosmos.test', org: 'acme', table: 'pages', max_body_bytes: 1_000_000 },
      max_rejects_per_run: 0,
    }) as unknown as Job;

  // Cosmos answers /describe with `d`, and any POST is recorded: a refused run must post nothing.
  const context = (d: Describe) => {
    const events: Record<string, unknown>[] = [];
    const posts: string[] = [];
    const cosmos = (async (url: string, init: RequestInit) => {
      if (init.method === 'POST') posts.push(url);
      return new Response(JSON.stringify(d), { status: 200 });
    }) as typeof fetch;
    const ctx: Ctx = {
      env: { ...env },
      log: (e) => void events.push(e),
      stateDir: dir,
      openSource: (j) => apiSource(j, cfg, env, { connector, fetch: okFetch, ...noSleep }),
      openDestination,
      fetch: cosmos,
      retry: { base_ms: 1, cap_ms: 5 },
    };
    return { ctx, events, posts };
  };

  // P7.2 D3 defines append_dedup as an upsert or an idempotent write, so a keyed lake is accepted. That supersedes the
  // upsert-only rule of P4.2 D4: the sink's sync modes are the only gate now.
  it('orbit check accepts a keyed lake table for an API source: its repeated write is idempotent (P7.2 D3; supersedes P4.2 D4)', async () => {
    const { ctx, events } = context(table({ kind: 'lake', write_mode: 'append_only' }));
    assert.equal(await checkJob(jobFor(), ctx), 0);
    assert.equal(events.find((e) => e.event === 'check')?.supported, true);
  });

  it('orbit check accepts an upsert table keyed by the connector key', async () => {
    const { ctx, events } = context(table());
    assert.equal(await checkJob(jobFor(), ctx), 0);
    assert.equal(events.find((e) => e.event === 'check')?.supported, true);
  });

  it('a run against a keyed lake table is not refused at start: no configuration error (P7.2 D3)', async () => {
    const { ctx, events } = context(table({ kind: 'lake', write_mode: 'append_only' }));
    await runJob(jobFor(), ctx);
    assert.notEqual(events.findLast((e) => e.event === 'failed')?.where, 'config');
  });
});
