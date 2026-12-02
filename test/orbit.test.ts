import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { sourceCollection } from '../src/contract.ts';
import { loadSettings } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import type { Json, Row, Source } from '../src/source.ts';

// ---- fake Cosmos -----------------------------------------------------------

interface Post { rows: Row[]; headers: IncomingMessage['headers']; url: string }
interface Scripted { status: number; body?: string; headers?: Record<string, string> }

let server: Server;
let baseUrl: string;
let requests = 0;
let posts: Post[] = [];
let tableDescribe: Record<string, unknown> = {};
let script: Scripted[] = []; // answers to the next POSTs, in order; then 201 (or a lake success)

const columns = ['id', 'name', 'customer', 'x'].map((name) => ({ name, type: 'text' }));
const upsertTable = { kind: 'operational', write_mode: 'upsert', key: ['id'], columns, schema_revision: 7, limits: { max_body_rows: 1000 } };
const fast = { base_ms: 1, cap_ms: 5 }; // real backoff would make the suite slow

before(async () => {
  server = createServer(async (req, res) => {
    requests++;
    if (req.method === 'GET') {
      res.end(JSON.stringify(tableDescribe));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const rows: Row[] = JSON.parse(body);
    posts.push({ rows, headers: req.headers, url: req.url ?? '' });
    const lakeOk: Scripted = { status: 200, body: JSON.stringify(rows.map((_, index) => ({ index, status: 'appended' }))) };
    const next = script.shift() ?? (tableDescribe.kind === 'lake' ? lakeOk : { status: 201 });
    res.writeHead(next.status, next.headers).end(next.body ?? '');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(() => { server.closeAllConnections(); server.close(); });

// ---- fixtures --------------------------------------------------------------

let dir: string;
let events: Record<string, unknown>[];
const env = () => ({ ORBIT_CONFIG: join(dir, 'orbit.config.yaml'), ORBIT_STATE_DIR: join(dir, 'state'), SOURCE_DATABASE_URL: 'postgres://x' });
const stateFile = () => join(dir, 'state', 'orders.json');
const log = (e: Record<string, unknown>) => void events.push(e);
const lastEvent = () => events[events.length - 1];
const failure = () => events.findLast((e) => e.event === 'failed');
const summaryOf = () => events.filter((e) => e.event === 'summary');
// Every line written to the rejects files of the job, across runs (P3.1 D3).
const rejectLines = (): Record<string, unknown>[] => {
  const folder = join(dir, 'state', 'rejects', 'orders');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap((f) => readFileSync(join(folder, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
};
const ok = { status: 201 } as const;
const rejectWith = (body: Record<string, unknown>, status = 400): Scripted => ({ status, body: JSON.stringify(body) });

const writeConfig = (extra = '') =>
  writeFileSync(
    join(dir, 'orbit.config.yaml'),
    `jobs:
  - name: orders
    source: { type: postgres, table: public.orders, watermark: updated_at, key: [id] }
    target: { type: cosmos, base_url: ${baseUrl}, org: acme, table: orders }
    batch_size: 1000
${extra}`,
  );

// In-memory source: the cursor is the number of rows already delivered. It offers the orders collection (P7.2 D1).
const memorySource = (total: number, size = 1000, gate?: Promise<void>): Source => ({
  catalog: () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })],
  async *batches(after: Json | null) {
    await gate;
    for (let at = typeof after === 'number' ? after : 0; at < total; at += size) {
      const end = Math.min(at + size, total);
      const rows = Array.from({ length: end - at }, (_, i) => ({ id: at + i, name: `n${at + i}` }));
      yield { rows, refs: rows.map((r) => `row:${r.id}`), cursorAfter: end };
    }
  },
});

// One batch with exactly these rows.
const oneBatch = (rows: Row[]): Source => ({
  catalog: () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })],
  async *batches() {
    yield { rows, refs: rows.map((_, i) => `row:${i}`), cursorAfter: rows.length };
  },
});

const run = (argv: string[], source: Source = memorySource(0)) =>
  main(argv, { env: env(), log, openSource: () => source, retry: fast });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-'));
  events = [];
  requests = 0;
  posts = [];
  script = [];
  tableDescribe = upsertTable;
  writeConfig();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ---- acceptance ------------------------------------------------------------

describe('orbit check', () => {
  it('prints the describe summary, exits 0 and writes nothing', async () => {
    assert.equal(await run(['check']), 0);
    assert.deepEqual(lastEvent(), {
      event: 'check',
      job: 'orders',
      kind: 'operational',
      write_mode: 'upsert',
      key: ['id'],
      schema_revision: 7,
      declaration: { accepts: ['records'], sync_modes: ['append_dedup'] },
      max_batch: { rows: 1000, bytes: 1_000_000 },
      collections: [{ name: 'orders', source_sync_mode: 'full_refresh', destination_sync_mode: 'append_dedup', source_defined_cursor: false, primary_key: ['id'] }],
      supported: true,
    });
    assert.equal(posts.length, 0);
    assert.equal(existsSync(join(dir, 'state')), false);
  });

  it('exits 2 for a table that offers no sync mode, so no job can write to it (P7.2 D7)', async () => {
    tableDescribe = { ...upsertTable, kind: 'lake', write_mode: 'append_only', key: [] };
    assert.equal(await run(['check']), 2);
    assert.match(String(lastEvent()?.reason), /'orders': the destination offers no sync mode for this target/);
    assert.equal(lastEvent()?.supported, false);
  });

  it('prints the worst-case spend of a source that names one, and sends nothing for it (P4.3 D4)', async () => {
    const source: Source = { ...memorySource(0), estimate: () => ({ worst_case_credits: 200 }) };
    assert.equal(await run(['check'], source), 0);
    assert.equal(lastEvent()?.worst_case_credits, 200);
    assert.equal(posts.length, 0);
  });
});

describe('config errors exit 2 before any connection', () => {
  it('unknown key', async () => {
    writeConfig('    surprise: 1\n');
    assert.equal(await run(['run']), 2);
    assert.equal(requests, 0);
  });

  it('missing env var', async () => {
    writeConfig('');
    const code = await main(['run'], { env: { ...env(), SOURCE_DATABASE_URL: undefined }, log, openSource: () => memorySource(10) });
    assert.equal(code, 2);
    assert.match(String(lastEvent()?.error), /SOURCE_DATABASE_URL/);
    assert.equal(requests, 0);
  });

  it('a secret in base_url', async () => {
    writeFileSync(
      join(dir, 'orbit.config.yaml'),
      `jobs:\n  - name: orders\n    source: { type: postgres, table: t, key: [id] }\n    target: { type: cosmos, base_url: "http://u:p@host", org: a, table: t }\n`,
    );
    assert.equal(await run(['run']), 2);
  });

  it('bad usage and unknown job', async () => {
    assert.equal(await run([]), 2);
    assert.equal(await run(['run', 'nope']), 2);
  });
});

describe('orbit run', () => {
  it('sends 10,000 rows in order and stores the last cursor', async () => {
    assert.equal(await run(['run'], memorySource(10_000)), 0);
    assert.equal(posts.length, 10);
    assert.deepEqual(posts.flatMap((p) => p.rows).map((r) => r.id), Array.from({ length: 10_000 }, (_, i) => i));
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).cursor, 10_000);
    assert.equal(existsSync(join(dir, 'state', 'orders.lock')), false);
    assert.equal(summaryOf().length, 1);
    assert.equal(lastEvent()?.event, 'summary');
    assert.equal(lastEvent()?.exit_code, 0);
    assert.equal(lastEvent()?.rows_read, 10_000);
    assert.equal(lastEvent()?.rows_sent, 10_000);
    assert.equal(lastEvent()?.rows_rejected, 0);
    assert.equal(events.filter((e) => e.event === 'batch').length, 10);
  });

  it('sends the upsert headers and resumes from the stored cursor', async () => {
    await run(['run'], memorySource(2500));
    assert.equal(posts[0]?.headers['cosmos-schema-revision'], '7');
    assert.equal(posts[0]?.headers.prefer, 'resolution=merge-duplicates,return=minimal');
    assert.equal(posts[0]?.url.endsWith('/v1/orgs/acme/tables/orders?on_conflict=id'), true);

    posts = [];
    await run(['run'], memorySource(3000));
    assert.deepEqual(posts.flatMap((p) => p.rows).map((r) => r.id), Array.from({ length: 500 }, (_, i) => 2500 + i));
  });

  it('applies mapping renames', async () => {
    writeConfig('    mapping: { name: customer }\n');
    await run(['run'], memorySource(2));
    assert.deepEqual(posts[0]?.rows[0], { id: 0, customer: 'n0' });
  });

  it('leaves the cursor at the last acknowledged batch when Cosmos refuses a batch', async () => {
    script = [ok, ok, rejectWith({ code: 'boom', retryable: 'no' }, 500)];
    assert.equal(await run(['run'], memorySource(10_000)), 1);
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).cursor, 2000);
    assert.equal(failure()?.where, 'rejects');
    assert.equal(failure()?.cursor, 2000);
    assert.equal(lastEvent()?.reason, 'rejects');
    assert.equal(lastEvent()?.rows_rejected, 1000);
  });

  it('refuses a table that cannot take a repeated write without sending anything, exit 2 (P7.2 D2)', async () => {
    tableDescribe = { ...upsertTable, kind: 'operational', write_mode: 'append_only', key: [] };
    assert.equal(await run(['run'], memorySource(10)), 2);
    assert.equal(posts.length, 0);
  });

  it('reports an unreachable source as a failure, not a crash', async () => {
    const unreachable = { ...env(), SOURCE_DATABASE_URL: 'postgres://u:secret@127.0.0.1:1/db' };
    assert.equal(await main(['run'], { env: unreachable, log, retry: fast }), 1);
    assert.equal(failure()?.where, 'source');
    assert.equal(failure()?.code, 'ECONNREFUSED');
    assert.ok(!JSON.stringify(events).includes('secret'), 'the password never reaches a log line');
  });
});

describe('mapping through a run (P2.3)', () => {
  it('a row without its key: the rest of the batch is sent, the run exits 1, and no checkpoint is saved', async () => {
    assert.equal(await run(['run'], oneBatch([{ id: 1, name: 'a' }, { name: 'no key' }, { id: 3, name: 'c' }])), 1);
    assert.deepEqual(posts.flatMap((p) => p.rows), [{ id: 1, name: 'a' }, { id: 3, name: 'c' }]);
    assert.equal(failure()?.where, 'rejects');
    assert.equal(lastEvent()?.rows_rejected, 1);
    assert.equal(existsSync(stateFile()), false);
  });

  it('source fields that are not table columns are dropped, and warned about once per run', async () => {
    assert.equal(await run(['run'], oneBatch([{ id: 1, junk: 1 }, { id: 2, junk: 2, other: 3 }])), 0);
    assert.deepEqual(posts[0]?.rows, [{ id: 1 }, { id: 2 }]);
    const warnings = events.filter((e) => e.event === 'warning');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]?.fields, ['junk', 'other']);
  });
});

describe('lock', () => {
  it('a second run of a running job exits 3 and does nothing', async () => {
    let open!: () => void;
    const first = run(['run'], memorySource(10, 1000, new Promise<void>((ok) => (open = ok))));
    while (!existsSync(join(dir, 'state', 'orders.lock'))) await new Promise((r) => setTimeout(r, 5));

    assert.equal(await run(['run'], memorySource(10)), 3);
    assert.equal(posts.length, 0);
    assert.equal(existsSync(stateFile()), false);

    open();
    assert.equal(await first, 0);
    assert.equal(posts.length, 1);
  });

  it('takes over a lock left by a dead process on this host', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid; // exited, so its pid is free
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(join(dir, 'state', 'orders.lock'), JSON.stringify({ pid: dead, host: hostname(), started_at: 'x' }));
    assert.equal(await run(['run'], memorySource(5)), 0);
    assert.equal(posts.length, 1);
  });
});

describe('orbit reset', () => {
  it('needs --yes, then deletes the state so the next run re-sends everything', async () => {
    await run(['run'], memorySource(1500));
    assert.equal(await run(['reset', 'orders']), 2);
    assert.equal(existsSync(stateFile()), true);

    assert.equal(await run(['reset', 'orders', '--yes']), 0);
    assert.equal(existsSync(stateFile()), false);

    posts = [];
    await run(['run'], memorySource(1500));
    assert.equal(posts.flatMap((p) => p.rows).length, 1500);
  });
});

// ---- P1.2 Cosmos client ----------------------------------------------------

describe('Cosmos client: retries (P1.2 D4)', () => {
  it('retries a retryable error with the same body, then succeeds', async () => {
    script = [{ status: 503, body: '{"retryable":"yes"}' }];
    assert.equal(await run(['run'], memorySource(2)), 0);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0]?.rows, posts[1]?.rows);
  });

  it('waits at least Retry-After seconds before the retry', async () => {
    script = [{ status: 503, headers: { 'Retry-After': '2' }, body: '{"retryable":"with_care"}' }];
    const started = Date.now();
    assert.equal(await run(['run'], memorySource(2)), 0);
    assert.ok(Date.now() - started >= 2000, 'retried before Retry-After elapsed');
  });

  it('gives up after the retry budget (5 tries) and fails the run', async () => {
    script = Array.from({ length: 5 }, () => ({ status: 503, body: '{"retryable":"yes"}' }));
    assert.equal(await run(['run'], memorySource(2)), 1);
    assert.equal(posts.length, 5);
    assert.equal(failure()?.where, 'destination');
    assert.match(String(failure()?.error), /gave up after 5 tries/);
  });

  it('retries a network error', async () => {
    let failed = false;
    const flaky: typeof fetch = (url, init) => {
      if (init?.method === 'POST' && !failed) {
        failed = true;
        return Promise.reject(new TypeError('fetch failed'));
      }
      return fetch(url, init);
    };
    assert.equal(await main(['run'], { env: env(), log, openSource: () => memorySource(5), fetch: flaky, retry: fast }), 0);
    assert.equal(posts.length, 1);
  });
});

describe('Cosmos client: refusals and stale schema (P1.2 D4, D5)', () => {
  it('stale_schema fails the run with its code, message, hint and the cursor', async () => {
    script = [ok, rejectWith({ code: 'stale_schema', message: 'schema moved', hint: 're-run orbit check', retryable: 'no' }, 409)];
    assert.equal(await run(['run'], memorySource(2500)), 1);
    assert.equal(posts.length, 2); // no retry of a stale schema
    assert.equal(failure()?.where, 'destination');
    assert.equal(failure()?.code, 'stale_schema');
    assert.equal(failure()?.message, 'schema moved');
    assert.equal(failure()?.hint, 're-run orbit check');
    assert.equal(failure()?.cursor, 1000);
  });

  it('a refused request is a rejected batch: one POST, every row in it goes to the rejects file, the run fails', async () => {
    script = [rejectWith({ code: 'invalid', hint: 'fix the type', retryable: 'not_as_sent' })];
    assert.equal(await run(['run'], memorySource(10)), 1);
    assert.equal(posts.length, 1);
    assert.equal(failure()?.where, 'rejects');
    assert.equal(lastEvent()?.rows_rejected, 10);
    const lines = rejectLines();
    assert.equal(lines.length, 10);
    assert.deepEqual(lines[0], { source_ref: 'row:0', reason: 'refused', code: 'invalid', hint: 'fix the type' });
  });

  it('a lake write re-sends only the retryable rows', async () => {
    tableDescribe = { ...upsertTable, kind: 'lake', write_mode: 'append_only' };
    script = [{
      status: 200,
      body: JSON.stringify([
        { index: 0, status: 'appended', retryable: false },
        { index: 1, status: 'busy', retryable: 'yes' },
        { index: 2, status: 'key_exists', retryable: false },
      ]),
    }];
    assert.equal(await run(['run'], memorySource(3)), 0);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1]?.rows, [{ id: 1, name: 'n1' }]);
  });

  it('a lake row refused for good fails the run', async () => {
    tableDescribe = { ...upsertTable, kind: 'lake', write_mode: 'append_only' };
    script = [{ status: 200, body: JSON.stringify([{ index: 0, status: 'invalid_type', retryable: 'no' }]) }];
    assert.equal(await run(['run'], memorySource(1)), 1);
    assert.equal(posts.length, 1);
    assert.equal(failure()?.where, 'rejects');
    assert.deepEqual(rejectLines(), [{ source_ref: 'row:0', reason: 'refused', code: 'invalid_type' }]);
  });
});

describe('Cosmos client: request shaping (P1.2 D2)', () => {
  it('dedupes by key with the last row winning, and sends each field set as its own request', async () => {
    const rows = [{ id: 1, name: 'a' }, { id: 2, x: 1 }, { id: 1, name: 'b' }];
    assert.equal(await run(['run'], oneBatch(rows)), 0);
    assert.deepEqual(posts.map((p) => p.rows), [[{ id: 1, name: 'b' }], [{ id: 2, x: 1 }]]);
  });

  it('packs requests within max_body_bytes, in order, and never sends a body over it', async () => {
    writeFileSync(
      join(dir, 'orbit.config.yaml'),
      `jobs:\n  - name: orders\n    source: { type: postgres, table: t, key: [id] }\n    target: { type: cosmos, base_url: ${baseUrl}, org: acme, table: orders, max_body_bytes: 60 }\n`,
    );
    assert.equal(await run(['run'], memorySource(5)), 0);
    assert.equal(posts.length, 3); // 2 + 2 + 1 rows: a third row would make 64 bytes
    for (const p of posts) assert.ok(Buffer.byteLength(JSON.stringify(p.rows)) <= 60);
    assert.deepEqual(posts.flatMap((p) => p.rows).map((r) => r.id), [0, 1, 2, 3, 4]);
  });

  it('a row over max_body_bytes is a rejected row: never sent, never cut, and the run stops with reason rejects (P4.2 D7)', async () => {
    writeFileSync(
      join(dir, 'orbit.config.yaml'),
      `jobs:\n  - name: orders\n    source: { type: postgres, table: t, key: [id] }\n    target: { type: cosmos, base_url: ${baseUrl}, org: acme, table: orders, max_body_bytes: 10 }\n`,
    );
    assert.equal(await run(['run'], memorySource(5)), 1);
    assert.equal(posts.length, 0);
    assert.equal(failure()?.where, 'rejects');
    assert.deepEqual(rejectLines().map((r) => r.reason), ['row_too_large', 'row_too_large', 'row_too_large', 'row_too_large', 'row_too_large']);
  });
});

// ---- P1.3 state file and lock edge cases -----------------------------------

describe('state file and lock (P1.3)', () => {
  const stateDir = () => join(dir, 'state');
  const lockPath = () => join(dir, 'state', 'orders.lock');

  it('a corrupt state file fails the run before anything is sent', async () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(stateFile(), '{"cursor": ');
    assert.equal(await run(['run'], memorySource(5)), 1);
    assert.equal(posts.length, 0);
    assert.equal(failure()?.where, 'state');
  });

  it('a lock held by another host is never taken over', async () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(lockPath(), JSON.stringify({ pid: 1, host: 'some-other-host', started_at: 'x' }));
    assert.equal(await run(['run'], memorySource(5)), 3);
    assert.equal(posts.length, 0);
    assert.equal(existsSync(lockPath()), true); // left as it was
  });

  it('an unreadable lock counts as held', async () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(lockPath(), 'not json');
    assert.equal(await run(['run'], memorySource(5)), 3);
    assert.equal(posts.length, 0);
  });

  it('a run leaves only the state file behind: no temp file, no lock', async () => {
    await run(['run'], memorySource(2500));
    assert.deepEqual(readdirSync(stateDir()).sort(), ['orders.json']);
  });

  it('settings default to orbit.config.yaml and .orbit, and reject an empty value', () => {
    assert.deepEqual(loadSettings({}), { configPath: 'orbit.config.yaml', stateDir: '.orbit' });
    assert.deepEqual(loadSettings({ ORBIT_STATE_DIR: '/var/lib/orbit' }), { configPath: 'orbit.config.yaml', stateDir: '/var/lib/orbit' });
    assert.throws(() => loadSettings({ ORBIT_STATE_DIR: '' }), (e) => e instanceof OrbitError && e.where === 'config');
  });
});

// ---- P3.1 run operations ---------------------------------------------------

// A lake reply for n rows, with the listed row positions refused for good.
const lakeBody = (n: number, bad: number[] = []) =>
  JSON.stringify(Array.from({ length: n }, (_, index) => (bad.includes(index) ? { index, status: 'invalid_type', retryable: 'no' } : { index, status: 'appended' })));
const lakeTable = () => {
  tableDescribe = { ...upsertTable, kind: 'lake', write_mode: 'append_only' };
};

describe('orbit run --dry-run (P3.1 D2)', () => {
  it('reads the first batch and plans its requests, and changes nothing', async () => {
    assert.equal(await main(['run', '--dry-run'], { env: env(), log, openSource: () => memorySource(2500), retry: fast }), 0);
    assert.equal(posts.length, 0);
    assert.equal(existsSync(join(dir, 'state')), false); // no state, no lock, no rejects folder
    const preview = events.find((e) => e.event === 'dry_run');
    assert.equal(preview?.rows_read, 1000);
    assert.deepEqual(preview?.requests, [{ rows: 1000, bytes: JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ id: i, name: `n${i}` }))).length, fields: ['id', 'name'] }]);
    assert.equal(lastEvent()?.event, 'summary');
    assert.equal(lastEvent()?.rows_sent, 0);
  });

  it('splits requests by field set, shows local rejections, and exits 1 where a real run would stop', async () => {
    assert.equal(await run(['run', '--dry-run'], oneBatch([{ id: 1, name: 'a' }, { id: 2, x: 1 }, { name: 'no key' }])), 1);
    const preview = events.find((e) => e.event === 'dry_run');
    assert.equal((preview?.requests as unknown[]).length, 2);
    assert.equal(preview?.rows_rejected, 1);
    assert.deepEqual(preview?.rejected, [{ source_ref: 'row:2', reason: 'missing_key', hint: 'column id' }]);
    assert.match(String(preview?.note), /not a write test/);
    assert.equal(posts.length, 0);
  });

  it('is an error on any command but run', async () => {
    assert.equal(await run(['check', '--dry-run']), 2);
    assert.equal(posts.length, 0);
  });
});

describe('max_rejects_per_run (P3.1 D3)', () => {
  it('with 10: the rest is sent, the checkpoint moves, the run exits 1 with reason rejects, and the 3 rejected rows are recorded without bodies', async () => {
    lakeTable();
    writeConfig('    max_rejects_per_run: 10\n');
    script = [{ status: 200, body: lakeBody(10, [1, 4, 7]) }];
    assert.equal(await run(['run'], memorySource(10)), 1);
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).cursor, 10);
    assert.equal(lastEvent()?.exit_code, 1);
    assert.equal(lastEvent()?.reason, 'rejects');
    assert.equal(lastEvent()?.rows_sent, 7);
    assert.equal(lastEvent()?.rows_rejected, 3);

    const lines = rejectLines();
    assert.deepEqual(lines.map((l) => l.source_ref), ['row:1', 'row:4', 'row:7']);
    for (const l of lines) assert.deepEqual(Object.keys(l).sort(), ['code', 'reason', 'source_ref']);
  });

  it('past the budget the run stops, and the checkpoint of the batch that overflowed does not move', async () => {
    lakeTable();
    writeConfig('    max_rejects_per_run: 2\n');
    script = [{ status: 200, body: lakeBody(1000, [0]) }, { status: 200, body: lakeBody(1000, [5, 6]) }];
    assert.equal(await run(['run'], memorySource(3000)), 1);
    assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).cursor, 1000);
    assert.equal(failure()?.where, 'rejects');
    assert.equal(lastEvent()?.reason, 'rejects');
    assert.equal(posts.length, 2);
  });

  it('a clean run leaves no rejects folder and one summary', async () => {
    await run(['run'], memorySource(2500));
    assert.equal(existsSync(join(dir, 'state', 'rejects')), false);
    assert.equal(summaryOf().length, 1);
    assert.equal(lastEvent()?.rows_read, 2500);
  });

  it('a negative budget is a config error', async () => {
    writeConfig('    max_rejects_per_run: -1\n');
    assert.equal(await run(['run'], memorySource(5)), 2);
    assert.equal(posts.length, 0);
  });
});

describe('run summaries and scheduling (P3.1 D1, D4)', () => {
  it('a retried request is one retry line and counted in the summary', async () => {
    script = [{ status: 503, body: '{"retryable":"yes"}' }];
    assert.equal(await run(['run'], memorySource(2)), 0);
    assert.equal(events.filter((e) => e.event === 'retry').length, 1);
    assert.equal(lastEvent()?.retries, 1);
  });

  it('every job runs even when one fails, and the exit code is the first non-zero job code', async () => {
    writeFileSync(
      join(dir, 'orbit.config.yaml'),
      `jobs:
  - name: orders
    source: { type: postgres, table: t, watermark: updated_at, key: [id] }
    target: { type: cosmos, base_url: ${baseUrl}, org: acme, table: orders }
  - name: refunds
    source: { type: postgres, table: r, watermark: updated_at, key: [id] }
    target: { type: cosmos, base_url: ${baseUrl}, org: acme, table: refunds }
`,
    );
    mkdirSync(join(dir, 'state'), { recursive: true });
    // orders holds a live lock (exit 3); refunds is refused (exit 1). Config order decides: 3.
    // process.ppid, not process.pid: our own pid with no live hold here counts as a lock left by an earlier process.
    writeFileSync(join(dir, 'state', 'orders.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), started_at: 'x' }));
    script = [rejectWith({ code: 'boom', retryable: 'no' }, 400)];
    assert.equal(await run(['run'], memorySource(2)), 3);
    assert.equal(summaryOf().length, 2);
    assert.equal(summaryOf()[1]?.exit_code, 1);
    assert.equal(existsSync(join(dir, 'state', 'refunds.json')), false);
  });
});
