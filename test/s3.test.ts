import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { main } from '../src/cli.ts';
import { loadConfig, type Job } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import { openSource, type Json, type Row, type Source } from '../src/source.ts';

// ---- fake S3 (path-style, so the real SDK client runs unchanged) ------------

const BUCKET = 'b';
let store = new Map<string, { body: Buffer; etag: string }>();
let gets: { key: string; ifMatch?: string }[] = [];
let pageSize = 1000;
let onGet: ((key: string) => void) | undefined; // runs once, before the next GET is answered

const put = (key: string, body: string | Buffer) => {
  const bytes = Buffer.from(body);
  store.set(key, { body: bytes, etag: `"${createHash('md5').update(bytes).digest('hex')}"` });
};

const xml = (res: ServerResponse, status: number, body: string) =>
  res.writeHead(status, { 'Content-Type': 'application/xml' }).end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
const fail = (res: ServerResponse, status: number, code: string) =>
  xml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);

function list(url: URL, res: ServerResponse) {
  const prefix = url.searchParams.get('prefix') ?? '';
  const token = url.searchParams.get('continuation-token') ?? '';
  const max = Math.min(Number(url.searchParams.get('max-keys') ?? pageSize), pageSize);
  const keys = [...store.keys()].filter((k) => k.startsWith(prefix) && k > token).sort();
  const page = keys.slice(0, max);
  const more = keys.length > page.length;
  const contents = page
    .map((k) => `<Contents><Key>${k}</Key><ETag>${store.get(k)?.etag}</ETag><Size>0</Size><StorageClass>STANDARD</StorageClass></Contents>`)
    .join('');
  const next = more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : '';
  xml(res, 200, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${prefix}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${more}</IsTruncated>${next}${contents}</ListBucketResult>`);
}

function get(key: string, req: IncomingMessage, res: ServerResponse) {
  const ifMatch = req.headers['if-match'];
  gets.push({ key, ifMatch });
  const hook = onGet;
  onGet = undefined;
  hook?.(key);
  const obj = store.get(key);
  if (!obj) return fail(res, 404, 'NoSuchKey');
  if (ifMatch !== undefined && ifMatch !== obj.etag) return fail(res, 412, 'PreconditionFailed');
  res.writeHead(200, { ETag: obj.etag, 'Content-Length': obj.body.length, 'Content-Type': 'application/octet-stream' }).end(obj.body);
}

let server: Server;
let baseUrl: string;

before(async () => {
  process.env.AWS_ACCESS_KEY_ID = 'test'; // the SDK's default chain reads these; the fake ignores them
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const [, bucket, ...rest] = url.pathname.split('/');
    if (bucket !== BUCKET) return fail(res, 404, 'NoSuchBucket');
    if (rest.join('/') === '') return list(url, res); // the SDK lists at "/b/", so the key is empty
    return get(decodeURIComponent(rest.join('/')), req, res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(() => { server.closeAllConnections(); server.close(); });

// ---- fixtures --------------------------------------------------------------

let dir: string;
before(() => { dir = mkdtempSync(join(tmpdir(), 'orbit-s3-')); });
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  store = new Map();
  gets = [];
  pageSize = 1000;
  onGet = undefined;
});

// A job built the way the CLI builds it, so zod defaults and refinements apply.
const jobOf = (source: string, batch = 2): Job => {
  const file = join(dir, 'orbit.config.yaml');
  writeFileSync(
    file,
    `jobs:\n  - name: s3\n    source: { type: s3, region: us-east-1, endpoint: ${baseUrl}, force_path_style: true, ${source} }\n    target: { type: cosmos, base_url: http://127.0.0.1:1, org: a, table: t }\n    batch_size: ${batch}\n`,
  );
  const [first] = loadConfig(file).jobs;
  if (!first) throw new Error('no job in the test config');
  return first;
};
const sourceOf = (source = 'bucket: b, prefix: in/, format: jsonl', batch = 2): Source => openSource(jobOf(source, batch), {});

const jsonl = (from: number, to: number, extra: string[] = []) =>
  Array.from({ length: to - from }, (_, i) => JSON.stringify({ id: from + i, v: `row ${from + i}` })).concat(extra).join('\n') + '\n';
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const idsOf = (rows: Row[]) => rows.map((r) => r.id);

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

// Stops after `n` batches, the way a kill does: the runner has saved the cursor of batch n and nothing after it.
async function killAfter(src: Source, n: number, start: Json | null = null) {
  const rows: Row[] = [];
  let cursor: Json | null = start;
  let batches = 0;
  for await (const b of src.batches(start)) {
    rows.push(...b.rows);
    cursor = b.cursorAfter;
    if (++batches === n) break;
  }
  return { rows, cursor };
}

const doneKeys = (cursor: Json | null) => Object.keys((cursor as { done: Record<string, string> }).done);
const currentOf = (cursor: Json | null) => (cursor as { current: { records: number } | null }).current;

// ---- tests -----------------------------------------------------------------

describe('S3 source (P2.2)', () => {
  it('reads every object in key order across pages, marks each done, and re-reads nothing next run', async () => {
    pageSize = 2;
    put('in/a.jsonl.gz', gzipSync(jsonl(0, 2000)));
    put('in/b.jsonl.gz', gzipSync(jsonl(2000, 4000)));
    put('in/c.jsonl.gz', gzipSync(jsonl(4000, 6000)));
    const src = sourceOf('bucket: b, prefix: in/, format: jsonl', 500);

    const first = await readAll(src);
    assert.deepEqual(idsOf(first.rows), range(0, 6000));
    assert.deepEqual(doneKeys(first.cursor), ['in/a.jsonl.gz', 'in/b.jsonl.gz', 'in/c.jsonl.gz']);
    assert.equal(currentOf(first.cursor), null);

    const second = await readAll(src, first.cursor);
    assert.equal(second.batches, 0);
  });

  it('finds a key that sorts before the others, and sends only that one next run', async () => {
    put('in/b.jsonl', jsonl(10, 13));
    const src = sourceOf();
    const first = await readAll(src);
    assert.deepEqual(idsOf(first.rows), [10, 11, 12]);

    put('in/a.jsonl', jsonl(0, 2));
    const second = await readAll(src, first.cursor);
    assert.deepEqual(idsOf(second.rows), [0, 1]);
  });

  it('re-reads a rewritten object from record 0 and leaves the others alone', async () => {
    put('in/a.jsonl', jsonl(0, 3));
    put('in/b.jsonl', jsonl(10, 12));
    const src = sourceOf();
    const first = await readAll(src);

    put('in/b.jsonl', jsonl(100, 104));
    const second = await readAll(src, first.cursor);
    assert.deepEqual(idsOf(second.rows), [100, 101, 102, 103]);
    assert.equal(gets.filter((g) => g.key === 'in/a.jsonl').length, 1);
  });

  it('a kill mid-file resumes at the saved record; rejected and blank lines are counted, not sent', async () => {
    // Every 10th valid line is followed by a line that is JSON but not an object: rejected, but still a record.
    // Every other line is blank: skipped, not a record.
    const body = range(0, 1000).reduce((text, i) => text + JSON.stringify({ id: i }) + '\n' + (i % 10 === 0 ? '[1,2]\n' : '\n'), '');
    put('in/a.jsonl', body);
    const src = sourceOf('bucket: b, prefix: in/, format: jsonl', 100);

    const killed = await killAfter(src, 4);
    assert.deepEqual(idsOf(killed.rows), range(0, 400));
    assert.equal(currentOf(killed.cursor)?.records, 440); // 400 objects + 40 rejected lines before them

    const rest = await readAll(src, killed.cursor);
    assert.deepEqual(idsOf(rest.rows), range(400, 1000));
  });

  it('overwriting the object before resuming restarts it from record 0', async () => {
    put('in/a.jsonl', jsonl(0, 1000));
    const src = sourceOf('bucket: b, prefix: in/, format: jsonl', 100);
    const killed = await killAfter(src, 4);

    put('in/a.jsonl', jsonl(5000, 5005));
    const rest = await readAll(src, killed.cursor);
    assert.deepEqual(idsOf(rest.rows), range(5000, 5005));
  });

  it('an object replaced between the listing and the resume GET restarts from 0 (IfMatch → 412)', async () => {
    put('in/a.jsonl', jsonl(0, 1000));
    const src = sourceOf('bucket: b, prefix: in/, format: jsonl', 100);
    const killed = await killAfter(src, 4);

    onGet = (key) => put(key, jsonl(7000, 7003)); // the replacement lands after the listing, before the GET
    const rest = await readAll(src, killed.cursor);
    assert.deepEqual(idsOf(rest.rows), range(7000, 7003));
    const [pinned, fresh] = gets.slice(-2);
    assert.ok(pinned?.ifMatch, 'the resume GET was conditional');
    assert.equal(fresh?.ifMatch, undefined, 'the restart GET was unconditional');
  });

  it('an object deleted after the listing is ignored, not an error', async () => {
    put('in/a.jsonl', jsonl(0, 2));
    put('in/b.jsonl', jsonl(10, 12));
    onGet = (key) => store.delete(key); // a.jsonl is the first GET: gone by the time it is read
    const run = await readAll(sourceOf());
    assert.deepEqual(idsOf(run.rows), [10, 11]);
    assert.deepEqual(doneKeys(run.cursor), ['in/b.jsonl']);
  });

  it('an empty object is marked done without sending rows, so it is not read again', async () => {
    put('in/a.jsonl', '');
    put('in/b.jsonl', jsonl(0, 2));
    const src = sourceOf();
    const first = await readAll(src);
    assert.deepEqual(doneKeys(first.cursor), ['in/a.jsonl', 'in/b.jsonl']);

    gets = [];
    await readAll(src, first.cursor);
    assert.deepEqual(gets, []);
  });

  it('reads only keys of the configured format; markers and other extensions are skipped', async () => {
    put('in/_SUCCESS', '');
    put('in/x.txt', jsonl(90, 91));
    put('in/folder/', '');
    put('in/a.csv', 'id\n80\n');
    put('in/a.jsonl', jsonl(0, 1));
    const run = await readAll(sourceOf());
    assert.deepEqual(idsOf(run.rows), [0]);
    assert.deepEqual(doneKeys(run.cursor), ['in/a.jsonl']);
  });

  it('CSV and JSONL with the same data give identical rows (CSV values are strings)', async () => {
    put('in/a.jsonl', '{"id":"1","name":"x, y"}\n{"id":"2","name":"plain"}\n');
    put('in/a.csv', 'id,name\n1,"x, y"\n2,plain\n');
    const fromJsonl = await readAll(sourceOf('bucket: b, prefix: in/, format: jsonl'));
    const fromCsv = await readAll(sourceOf('bucket: b, prefix: in/, format: csv'));
    assert.deepEqual(fromCsv.rows, fromJsonl.rows);
    assert.deepEqual(fromCsv.rows[0], { id: '1', name: 'x, y' });
  });

  it('a CSV delimiter other than comma is honoured', async () => {
    put('in/a.csv', 'id;name\n1;a\n');
    const run = await readAll(sourceOf('bucket: b, prefix: in/, format: csv, delimiter: ";"'));
    assert.deepEqual(run.rows, [{ id: '1', name: 'a' }]);
  });

  it('a corrupt gzip fails the run as a source error and does not hang', { timeout: 5000 }, async () => {
    put('in/bad.jsonl.gz', Buffer.from('this is not gzip'));
    await assert.rejects(readAll(sourceOf()), (e) => e instanceof OrbitError && e.where === 'source');
  });

  it('a stored cursor that does not fit the job is a state error', async () => {
    await assert.rejects(readAll(sourceOf(), { done: 'not-a-map' }), (e) => e instanceof OrbitError && e.where === 'state');
  });

  it('check lists one page; a missing bucket is a source error', async () => {
    put('in/a.jsonl', jsonl(0, 1));
    assert.equal(await sourceOf().check?.(), null);
    await assert.rejects(sourceOf('bucket: nope, prefix: in/, format: jsonl').check!(), (e) => e instanceof OrbitError && e.where === 'source');
  });

  it('config: delimiter is csv-only, and format is required', () => {
    assert.throws(() => jobOf('bucket: b, format: jsonl, delimiter: ";"'), (e) => e instanceof OrbitError && e.where === 'config');
    assert.throws(() => jobOf('bucket: b'), (e) => e instanceof OrbitError && e.where === 'config');
  });
});

// ---- through the CLI: source -> Cosmos -> state file (P1.1, P1.3) -----------

describe('S3 through the CLI', () => {
  let cosmos: Server;
  let cosmosUrl: string;
  let posted: Row[] = [];

  before(async () => {
    cosmos = createServer(async (req, res) => {
      if (req.method === 'GET') {
        res.end(JSON.stringify({ kind: 'operational', write_mode: 'upsert', key: ['id'], columns: [{ name: 'id', type: 'bigint' }, { name: 'v', type: 'text' }], schema_revision: 1, limits: { max_body_rows: 1000 } }));
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      posted.push(...(JSON.parse(body) as Row[]));
      res.writeHead(201).end();
    });
    await new Promise<void>((ok) => cosmos.listen(0, '127.0.0.1', ok));
    const addr = cosmos.address();
    cosmosUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  after(() => { cosmos.closeAllConnections(); cosmos.close(); });

  it('a run sends each row once and saves one state file; the next run sends nothing', async () => {
    const run = mkdtempSync(join(dir, 'cli-'));
    writeFileSync(
      join(run, 'orbit.config.yaml'),
      `jobs:\n  - name: s3\n    source: { type: s3, bucket: ${BUCKET}, prefix: in/, format: jsonl, region: us-east-1, endpoint: ${baseUrl}, force_path_style: true }\n    target: { type: cosmos, base_url: ${cosmosUrl}, org: acme, table: t }\n    batch_size: 2\n    collections: [{ name: ${BUCKET}/in/, primary_key: [id] }]\n`,
    );
    const env = { ORBIT_CONFIG: join(run, 'orbit.config.yaml'), ORBIT_STATE_DIR: join(run, 'state') };
    const log = () => undefined;
    put('in/a.jsonl', jsonl(0, 3));
    put('in/b.jsonl', jsonl(10, 12));

    posted = [];
    assert.equal(await main(['run', 's3'], { env, log }), 0);
    assert.deepEqual(posted.map((r) => r.id), [0, 1, 2, 10, 11]);
    const state = JSON.parse(readFileSync(join(run, 'state', 's3.json'), 'utf8')) as { cursor: Json };
    assert.deepEqual(doneKeys(state.cursor), ['in/a.jsonl', 'in/b.jsonl']);

    posted = [];
    assert.equal(await main(['run', 's3'], { env, log }), 0);
    assert.deepEqual(posted, []);
  });

  it('each row carries its object key and record number as source_ref, for the rejects file (P3.1 D3)', async () => {
    put('refs/a.jsonl', '{"id":0}\nnot json\n{"id":2}\n');
    const refs: string[] = [];
    for await (const b of sourceOf('bucket: b, prefix: refs/, format: jsonl', 5).batches(null)) refs.push(...b.refs);
    assert.deepEqual(refs, ['refs/a.jsonl#1', 'refs/a.jsonl#3']); // record 2 is not an object: counted, not a row
  });
});
