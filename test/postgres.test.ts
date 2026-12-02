import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { main } from '../src/cli.ts';
import { loadConfig, type Job } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import { openSource, type Json, type Row, type Source } from '../src/source.ts';

// Real Postgres (P2.1 acceptance). Set ORBIT_TEST_PG_DSN to a database the suite may create a schema in.
const dsn = process.env.ORBIT_TEST_PG_DSN;
const schema = `orbit_t_${randomUUID().replaceAll('-', '')}`;
let db: Client;
let dir: string;

before(async () => {
  if (!dsn) return;
  db = new Client({ connectionString: dsn });
  await db.connect();
  await db.query(`CREATE SCHEMA ${schema}`);
  dir = mkdtempSync(join(tmpdir(), 'orbit-pg-'));
});
after(async () => {
  if (!dsn) return;
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
  rmSync(dir, { recursive: true, force: true });
});

// ---- fixtures --------------------------------------------------------------

// A job built the way the CLI builds it, so zod defaults apply. `lag_seconds: 0` unless a test says otherwise.
const job = (source: string, batch = 1000): Job => {
  const file = join(dir, 'orbit.config.yaml');
  writeFileSync(
    file,
    `jobs:\n  - name: orders\n    source: { type: postgres, ${source} }\n    target: { type: cosmos, base_url: http://127.0.0.1:1, org: a, table: t }\n    batch_size: ${batch}\n`,
  );
  const [first] = loadConfig(file).jobs;
  if (!first) throw new Error('no job in the test config');
  return first;
};
const sourceOf = (j: Job, url = dsn ?? ''): Source => openSource(j, { SOURCE_DATABASE_URL: url });
const table = async (name: string, columns: string): Promise<string> => {
  await db.query(`CREATE TABLE ${schema}.${name} (${columns})`);
  return `${schema}.${name}`;
};

// Reads every batch of a run. `cursor` is the last cursorAfter, which the next run starts from.
async function readAll(src: Source, start: Json | null = null) {
  const rows: Row[] = [];
  let cursor: Json | null = start;
  let batches = 0;
  for await (const b of src.batches(start)) {
    rows.push(...b.rows);
    cursor = b.cursorAfter;
    batches++;
  }
  return { rows, cursor, batches };
}
const ids = (rows: Row[]) => rows.map((r) => Number(r.id));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// ---- tests -----------------------------------------------------------------

describe('postgres source', { skip: dsn ? false : 'set ORBIT_TEST_PG_DSN to run the Postgres tests' }, () => {
  it('reads in keyset pages, and a run with no changes reads nothing', async () => {
    const t = await table('keyset', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL, name text');
    await db.query(`INSERT INTO ${t} SELECT g, timestamptz '2026-01-01' + g * interval '1 second', 'n' || g FROM generate_series(1, 12) g`);
    const j = job(`table: ${t}, watermark: updated_at, key: [id], lag_seconds: 0`, 5);

    const first = await readAll(sourceOf(j));
    assert.deepEqual(ids(first.rows), range(1, 12));
    assert.equal(first.batches, 3); // 5, 5, 2: a short page ends the run
    assert.ok(!('__orbit_w' in (first.rows[0] ?? {})), 'helper columns never reach the rows');

    assert.equal((await readAll(sourceOf(j), first.cursor)).rows.length, 0);
  });

  it('after a run, the next run sends exactly the 10 updated and 5 inserted rows', async () => {
    const t = await table('changes', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL, name text');
    await db.query(`INSERT INTO ${t} SELECT g, timestamptz '2026-01-01' + g * interval '1 second', 'n' FROM generate_series(1, 12) g`);
    const j = job(`table: ${t}, watermark: updated_at, key: [id], lag_seconds: 0`, 5);
    const { cursor } = await readAll(sourceOf(j));

    await db.query(`UPDATE ${t} SET updated_at = timestamptz '2026-06-01' WHERE id <= 10`);
    await db.query(`INSERT INTO ${t} SELECT g, timestamptz '2026-06-02', 'new' FROM generate_series(13, 17) g`);
    assert.deepEqual(ids((await readAll(sourceOf(j), cursor)).rows), [...range(1, 10), ...range(13, 17)]);
  });

  it('20,000 rows sharing one microsecond timestamp are each read once, and the run ends', async () => {
    const t = await table('ties', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} SELECT g, timestamptz '2026-03-04 05:06:07.123456+00' FROM generate_series(1, 20000) g`);
    const r = await readAll(sourceOf(job(`table: ${t}, watermark: updated_at, key: [id]`, 5000)));
    assert.equal(r.rows.length, 20000);
    assert.equal(new Set(ids(r.rows)).size, 20000);
    assert.equal(r.batches, 4);
  });

  it('rows changed within lag_seconds wait for the next run', async () => {
    const t = await table('lag', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} VALUES (1, now()), (2, now() - interval '1 hour')`);
    const j = job(`table: ${t}, watermark: updated_at, key: [id], lag_seconds: 30`);
    assert.deepEqual(ids((await readAll(sourceOf(j))).rows), [2]);
  });

  it('a writer inserting during the run does not keep it alive', async () => {
    const t = await table('live', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} SELECT g, timestamptz '2026-01-01' FROM generate_series(1, 10) g`);
    const src = sourceOf(job(`table: ${t}, watermark: updated_at, key: [id]`, 5));
    const seen: number[] = [];
    let writes = 0;
    for await (const b of src.batches(null)) {
      seen.push(...ids(b.rows));
      if (writes++ < 3) {
        await db.query(`INSERT INTO ${t} SELECT 100 + g + ${writes * 10}, clock_timestamp() FROM generate_series(0, 4) g`);
      }
    }
    assert.deepEqual(seen, range(1, 10));
  });

  it('full mode (no watermark) re-reads the whole table on every run', async () => {
    const t = await table('full', 'id bigint PRIMARY KEY, name text');
    await db.query(`INSERT INTO ${t} SELECT g, 'n' FROM generate_series(1, 3) g`);
    const j = job(`table: ${t}, key: [id]`, 2);
    const first = await readAll(sourceOf(j));
    const second = await readAll(sourceOf(j), first.cursor);
    assert.deepEqual(ids(second.rows), [1, 2, 3]);
    assert.equal(second.batches, 2); // 2, 1
  });

  it('a bigint watermark is compared as a number', async () => {
    const t = await table('seq', 'id bigint PRIMARY KEY, name text');
    await db.query(`INSERT INTO ${t} SELECT g, 'n' FROM generate_series(1, 7) g`);
    const j = job(`table: ${t}, watermark: id, key: [id]`, 3);
    const first = await readAll(sourceOf(j));
    assert.deepEqual(ids(first.rows), range(1, 7));
    await db.query(`INSERT INTO ${t} VALUES (8, 'n'), (9, 'n')`);
    assert.deepEqual(ids((await readAll(sourceOf(j), first.cursor)).rows), [8, 9]);
  });

  it('a timestamp without time zone watermark and a text key page through ties', async () => {
    const t = await table('local_ts', 'code text PRIMARY KEY, updated_at timestamp NOT NULL');
    await db.query(`INSERT INTO ${t} SELECT 'c' || lpad(g::text, 2, '0'), timestamp '2026-02-02 10:00:00.000001' FROM generate_series(1, 7) g`);
    const j = job(`table: ${t}, watermark: updated_at, key: [code], lag_seconds: 0`, 3);
    const first = await readAll(sourceOf(j));
    assert.deepEqual(first.rows.map((r) => r.code), ['c01', 'c02', 'c03', 'c04', 'c05', 'c06', 'c07']);
    assert.equal(first.batches, 3);
    assert.equal((await readAll(sourceOf(j), first.cursor)).rows.length, 0);
  });

  it('a view is read like a table, with only the configured columns', async () => {
    const t = await table('base', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL, name text, secret text');
    await db.query(`INSERT INTO ${t} VALUES (1, timestamptz '2026-01-01', 'a', 'x'), (2, timestamptz '2026-01-02', 'skip', 'y')`);
    await db.query(`CREATE VIEW ${schema}.v AS SELECT * FROM ${t} WHERE name <> 'skip'`);
    const j = job(`table: ${schema}.v, columns: [id, name], watermark: updated_at, key: [id]`);
    const r = await readAll(sourceOf(j));
    assert.deepEqual(r.rows, [{ id: '1', name: 'a' }]);
  });

  it('timestamptz with microseconds, numeric, int8, date, jsonb and bytea reach the mapper with no precision lost (P2.3 D2)', async () => {
    const t = await table('types', 'id bigint PRIMARY KEY, ts timestamptz NOT NULL, amount numeric(20,4), big int8, day date, doc jsonb, blob bytea');
    await db.query(
      `INSERT INTO ${t} VALUES (1, timestamptz '2026-03-04 05:06:07.123456+00', 1234567890123456.7890, 9223372036854775807, date '2026-03-04', '{"a":[1,2]}', '\\x0102ff')`,
    );
    const { rows } = await readAll(sourceOf(job(`table: ${t}, watermark: ts, key: [id], lag_seconds: 0`)));
    const [row] = rows;
    assert.equal(row?.id, '1');
    assert.match(String(row?.ts), /\.123456/, 'the microseconds survive');
    assert.equal(row?.amount, '1234567890123456.7890');
    assert.equal(row?.big, '9223372036854775807');
    assert.equal(row?.day, '2026-03-04');
    assert.deepEqual(row?.doc, { a: [1, 2] });
    assert.equal(row?.blob, 'AQL/', 'bytea is base64');
  });

  it('check reports a NULL watermark, and the run never reads those rows', async () => {
    const t = await table('nulls', 'id bigint PRIMARY KEY, updated_at timestamptz');
    await db.query(`INSERT INTO ${t} VALUES (1, timestamptz '2026-01-01'), (2, NULL)`);
    const j = job(`table: ${t}, watermark: updated_at, key: [id]`);
    assert.match(String(await sourceOf(j).check?.()), /NULL values/);
    assert.deepEqual(ids((await readAll(sourceOf(j))).rows), [1]);
  });

  it('check passes a clean table', async () => {
    const t = await table('clean', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} VALUES (1, timestamptz '2026-01-01')`);
    assert.equal(await sourceOf(job(`table: ${t}, watermark: updated_at, key: [id]`)).check?.(), null);
  });

  it('a wrong password fails as a source error with the SQLSTATE code, and the DSN never appears', async () => {
    const t = await table('auth', 'id bigint PRIMARY KEY');
    const wrong = new URL(dsn ?? 'postgres://x');
    wrong.password = 'wrong-password-xyz';
    const j = job(`table: ${t}, key: [id]`);
    await assert.rejects(readAll(sourceOf(j, wrong.href)), (e: unknown) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'source');
      assert.equal(e.details?.code, '28P01');
      assert.ok(!e.message.includes('wrong-password-xyz') && !e.message.includes(wrong.href));
      return true;
    });
  });

  it('a stored cursor that does not fit the job is a state error', async () => {
    const t = await table('stale', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    const j = job(`table: ${t}, watermark: updated_at, key: [id]`);
    await assert.rejects(readAll(sourceOf(j), { k: ['1', '2'] }), (e: unknown) => e instanceof OrbitError && e.where === 'state');
  });

  it('a watermark that is not a timestamp or bigint is refused', async () => {
    const t = await table('textwm', 'id bigint PRIMARY KEY, updated_at text NOT NULL');
    await assert.rejects(readAll(sourceOf(job(`table: ${t}, watermark: updated_at, key: [id]`))), /use timestamp, timestamptz or bigint/);
  });

  it('a missing column names the column', async () => {
    const t = await table('nocol', 'id bigint PRIMARY KEY');
    await assert.rejects(readAll(sourceOf(job(`table: ${t}, key: [nope]`))), /has no column 'nope'/);
  });

  it('a DSN that is not a postgres URL is a config error, before any connection', () => {
    assert.throws(() => sourceOf(job(`table: t, key: [id]`), 'http://example.com/db'), (e: unknown) => e instanceof OrbitError && e.where === 'config');
  });

  it('every row carries its key tuple as source_ref, and a batch reports the lag of its newest watermark (P3.1 D1, D3)', async () => {
    const t = await table('refs_lag', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} VALUES (1, now() - interval '120 seconds'), (2, now() - interval '100 seconds')`);
    const batches = [];
    for await (const b of sourceOf(job(`table: ${t}, watermark: updated_at, key: [id], lag_seconds: 0`)).batches(null)) batches.push(b);
    assert.deepEqual(batches[0]?.refs, ['["1"]', '["2"]']);
    assert.ok((batches[0]?.lag_seconds ?? -1) >= 99 && (batches[0]?.lag_seconds ?? 0) < 200, `lag ${batches[0]?.lag_seconds}`);
  });

  it('a bigint watermark has no time to lag behind, so a batch reports no lag', async () => {
    const t = await table('refs_bigint', 'id bigint PRIMARY KEY, seq bigint NOT NULL');
    await db.query(`INSERT INTO ${t} VALUES (1, 10)`);
    const batches = [];
    for await (const b of sourceOf(job(`table: ${t}, watermark: seq, key: [id], lag_seconds: 0`)).batches(null)) batches.push(b);
    assert.equal(batches[0]?.lag_seconds, undefined);
  });
});

// Through main(): exit codes and log lines. A stub Cosmos answers /describe only, so nothing is written.
describe('postgres through the CLI', { skip: dsn ? false : 'set ORBIT_TEST_PG_DSN to run the Postgres tests' }, () => {
  let cosmos: Server;
  let base: string;
  let events: Record<string, unknown>[];

  before(async () => {
    if (!dsn) return;
    cosmos = createServer((_req, res) => res.end(JSON.stringify({ kind: 'operational', write_mode: 'upsert', key: ['id'], columns: [{ name: 'id', type: 'bigint' }], schema_revision: 1 })));
    await new Promise<void>((ok) => cosmos.listen(0, '127.0.0.1', ok));
    const addr = cosmos.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  after(() => {
    if (dsn) cosmos.close();
  });

  const cli = (table: string, url: string, argv: string[]) => {
    writeFileSync(
      join(dir, 'cli.yaml'),
      `jobs:\n  - name: orders\n    source: { type: postgres, table: ${table}, watermark: updated_at, key: [id], lag_seconds: 0 }\n    target: { type: cosmos, base_url: ${base}, org: a, table: t }\n`,
    );
    events = [];
    const env = { ORBIT_CONFIG: join(dir, 'cli.yaml'), ORBIT_STATE_DIR: join(dir, 'state'), SOURCE_DATABASE_URL: url };
    return main(argv, { env, log: (e) => void events.push(e), retry: { base_ms: 1, cap_ms: 5 } });
  };

  it('a wrong password exits 1, names the class in the log line, and leaks no DSN or password', async () => {
    const wrong = new URL(dsn ?? 'postgres://x');
    wrong.password = 'wrong-password-xyz';
    assert.equal(await cli('public.nothing', wrong.href, ['run']), 1);
    const failed = events.findLast((e) => e.event === 'failed');
    assert.equal(failed?.where, 'source');
    assert.equal(failed?.code, '28P01');
    assert.equal(events.at(-1)?.event, 'summary');
    assert.equal(events.at(-1)?.exit_code, 1);
    const everything = JSON.stringify(events);
    assert.ok(!everything.includes('wrong-password-xyz') && !everything.includes(wrong.href));
  });

  it('the summary reports lag_seconds: the age of the newest watermark read', async () => {
    const t = await table('cli_lag', 'id bigint PRIMARY KEY, updated_at timestamptz NOT NULL');
    await db.query(`INSERT INTO ${t} VALUES (1, now() - interval '60 seconds')`);
    assert.equal(await cli(t, dsn ?? '', ['run']), 0);
    const summary = events.at(-1);
    assert.equal(summary?.event, 'summary');
    assert.ok(Number(summary?.lag_seconds) >= 59 && Number(summary?.lag_seconds) < 200, `lag ${summary?.lag_seconds}`);
  });

  it('check exits 1 and says why when the watermark has NULLs', async () => {
    const t = await table('cli_nulls', 'id bigint PRIMARY KEY, updated_at timestamptz');
    await db.query(`INSERT INTO ${t} VALUES (1, NULL)`);
    assert.equal(await cli(t, dsn ?? '', ['check']), 1);
    assert.equal(events.at(-1)?.supported, false);
    assert.match(String(events.at(-1)?.reason), /NULL values/);
  });
});
