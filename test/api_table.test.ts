import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { z } from 'zod';
import type { Job } from '../src/config.ts';
import type { Describe } from '../src/cosmos.ts';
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

// A /describe answer, as the mapper sees it after parsing.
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
    assert.equal(open(fake([]), { src: 'title' }).tableProblem?.(table()) ?? null, null);
  });

  it('an append-only table is refused: an API source writes only upsert tables (D4)', () => {
    const reason = open(fake([])).tableProblem?.(table({ write_mode: 'append_only' }));
    assert.match(reason ?? '', /upsert tables/);
  });

  it('a keyed lake table is refused too, because it is not upsert (D4)', () => {
    const reason = open(fake([])).tableProblem?.(table({ kind: 'lake', write_mode: 'append_only' }));
    assert.match(reason ?? '', /upsert tables/);
  });

  it('a table key that is not the connector key is refused, and both keys are named (D2)', () => {
    const reason = open(fake([])).tableProblem?.(table({ key: ['sku'] }));
    assert.match(reason ?? '', /\[sku\].*\[id\]/s);
  });

  it('a composite key matches whatever the order of its columns', () => {
    const source = open(fake([], ['a', 'b']));
    assert.equal(source.tableProblem?.(table({ key: ['b', 'a'], columns: [{ name: 'a', type: 'text' }, { name: 'b', type: 'text' }] })) ?? null, null);
  });

  it('a mapped column the table does not have is named and refused (D8)', () => {
    const reason = open(fake([]), { customer_name: 'customer' }).tableProblem?.(table());
    assert.match(reason ?? '', /customer/);
  });

  it('a table column the job does not map is fine (D8 covers mapped columns only)', () => {
    assert.equal(open(fake([]), { src: 'title' }).tableProblem?.(table()) ?? null, null);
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
      target: { base_url: 'http://cosmos.test', org: 'acme', table: 'pages', max_body_bytes: 1_000_000 },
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
      fetch: cosmos,
      retry: { base_ms: 1, cap_ms: 5 },
    };
    return { ctx, events, posts };
  };

  it('orbit check refuses a keyed lake table that is not upsert, with the rule that failed, and exits 1 (D4 is stricter than P1.2 D1)', async () => {
    const { ctx, events } = context(table({ kind: 'lake', write_mode: 'append_only' }));
    assert.equal(await checkJob(jobFor(), ctx), 1);
    const check = events.find((e) => e.event === 'check');
    assert.equal(check?.supported, false);
    assert.match(String(check?.reason), /upsert tables/);
  });

  it('orbit check accepts an upsert table keyed by the connector key', async () => {
    const { ctx, events } = context(table());
    assert.equal(await checkJob(jobFor(), ctx), 0);
    assert.equal(events.find((e) => e.event === 'check')?.supported, true);
  });

  it('a run against a keyed lake table that is not upsert fails at start, before any POST', async () => {
    const { ctx, events, posts } = context(table({ kind: 'lake', write_mode: 'append_only' }));
    assert.equal(await runJob(jobFor(), ctx), 1);
    assert.equal(posts.length, 0);
    assert.equal(events.findLast((e) => e.event === 'failed')?.where, 'cosmos');
  });
});
