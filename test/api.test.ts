import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after as afterAll, describe, it } from 'node:test';
import { z } from 'zod';
import { apiSource, type ApiConfig } from '../src/sources/api.ts';
import { loadConfig, type Job } from '../src/config.ts';
import type { Connector, Request, Step } from '../src/connector.ts';
import { CONNECTORS } from '../src/connectors.ts';
import { OrbitError } from '../src/error.ts';
import type { Batch, Json } from '../src/source.ts';

// ---- fixtures: a fake clock, a scripted fetch, and three fake connectors ----------------------

const TOKEN = 'sekret-token-value';
const job = { name: 'pages' } as Job;
const cfg = { type: 'api', connector: 'fake', token_env: 'TOKEN', settings: {} } as ApiConfig;
const env = { TOKEN };

const clock = () => {
  let t = 0;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)), sleeps };
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';
// Replies come from the queue in order; the last one repeats when the queue is empty.
function scripted(replies: Reply[]) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string> });
    const r = replies.length > 1 ? replies.shift()! : replies[0]!;
    if (r === 'network') throw new TypeError(`fetch failed for ${url}`); // a message that carries the URL
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

const RETRY = { base_ms: 1, cap_ms: 5 };
function open(connector: Connector, replies: Reply[], extra: { retry?: object; random?: () => number } = {}) {
  const c = clock();
  const f = scripted(replies);
  const source = apiSource(job, cfg, env, {
    connector,
    fetch: f.fetch,
    retry: { ...RETRY, ...extra.retry },
    sleep: c.sleep,
    now: c.now,
    random: extra.random ?? (() => 0),
  });
  return { source, sleeps: c.sleeps, calls: f.calls };
}

async function collect(source: ReturnType<typeof open>['source'], after: Json | null = null, dryRun = false): Promise<Batch[]> {
  const out: Batch[] = [];
  for await (const b of source.batches(after, { dryRun })) out.push(b);
  return out;
}

async function failureOf(p: Promise<unknown>): Promise<OrbitError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof OrbitError, `expected an OrbitError, got ${String(e)}`);
    return e;
  }
  assert.fail('expected a failure');
}

const classOf = (e: OrbitError) => e.details?.class;

// Cursor flow: GET /items?since=N, pages of `page` items, the cursor is the last item's `t`.
const itemsBody = z.object({ items: z.array(z.object({ id: z.string(), t: z.number() })) });
const pageState = z.object({ since: z.number() });
const settings = z.strictObject({ base: z.string().default('https://api.example.test'), page: z.number().int().positive().default(2) });
type Settings = z.output<typeof settings>;

const pages: Connector<typeof settings> = {
  settings,
  state: pageState,
  version: 1,
  key: ['id'],
  pace_ms: 0,
  probe: (s: Settings): Request => ({ method: 'GET', url: `${s.base}/me`, billable: false, repeatable: true }),
  request: (s: Settings, st: Json | null): Request => {
    const since = st === null ? 0 : pageState.parse(st).since;
    return { method: 'GET', url: `${s.base}/items?since=${since}`, billable: false, repeatable: true };
  },
  read: (s: Settings, st: Json | null, a) => {
    const body = itemsBody.parse(a.body);
    const since = st === null ? 0 : pageState.parse(st).since;
    return {
      records: body.items.map((i) => ({ row: { id: i.id, t: i.t }, ref: i.id })),
      state: { since: body.items.at(-1)?.t ?? since },
      more: body.items.length === s.page,
    };
  },
};

// Job flow: POST /crawl starts one billable job; the job id is saved at once; then poll until it completes.
const crawlState = z.object({ job: z.string().optional(), done: z.boolean().optional() });
const crawl: Connector<typeof settings> = {
  settings,
  state: crawlState,
  version: 1,
  key: ['id'],
  pace_ms: 0,
  probe: (s: Settings): Request => ({ method: 'GET', url: `${s.base}/me`, billable: false, repeatable: true }),
  request: (s: Settings, st: Json | null): Request => {
    const id = st === null ? undefined : crawlState.parse(st).job;
    if (id === undefined) return { method: 'POST', url: `${s.base}/crawl`, billable: true, repeatable: false };
    return { method: 'GET', url: `${s.base}/crawl/${id}`, billable: false, repeatable: true };
  },
  read: (_s: Settings, st: Json | null, a): Step => {
    const id = st === null ? undefined : crawlState.parse(st).job;
    if (id === undefined) {
      return { records: [], state: { job: z.object({ id: z.string() }).parse(a.body).id }, more: true, counters: { credits_used: 1 } };
    }
    const body = z.object({ status: z.enum(['scraping', 'completed']), items: z.array(z.object({ id: z.string(), t: z.number() })).default([]) }).parse(a.body);
    if (body.status === 'scraping') return { records: [], state: { job: id }, more: true, wait_ms: 1000 };
    return { records: body.items.map((i) => ({ row: { id: i.id, t: i.t }, ref: i.id })), state: { job: id, done: true }, more: false };
  },
};

const otherVersion = { ...pages, version: 2 } as Connector<typeof settings>;

// ---- tests -----------------------------------------------------------------

describe('api source: cursor flow (D4, D7)', () => {
  it('yields one batch per answer, each checkpointed with the connector version', async () => {
    const { source } = open(pages, [
      { status: 200, body: { items: [{ id: 'a', t: 1 }, { id: 'b', t: 2 }] } },
      { status: 200, body: { items: [{ id: 'c', t: 3 }] } },
    ]);
    const batches = await collect(source);
    assert.deepEqual(batches.map((b) => b.rows), [[{ id: 'a', t: 1 }, { id: 'b', t: 2 }], [{ id: 'c', t: 3 }]]);
    assert.deepEqual(batches.map((b) => b.refs), [['a', 'b'], ['c']]);
    assert.deepEqual(batches.map((b) => b.cursorAfter), [{ v: 1, s: { since: 2 } }, { v: 1, s: { since: 3 } }]);
  });

  it('resumes from the stored cursor on the next run', async () => {
    const { source, calls } = open(pages, [{ status: 200, body: { items: [] } }]);
    await collect(source, { v: 1, s: { since: 7 } });
    assert.match(calls[0]!.url, /since=7$/);
  });

  it('starts over when the stored cursor has another version (D4)', async () => {
    const { source, calls } = open(pages, [{ status: 200, body: { items: [] } }]);
    await collect(source, { v: 0, s: { since: 99 } });
    assert.match(calls[0]!.url, /since=0$/);
  });

  it('fails a corrupt stored state as a state error, not a silent restart', async () => {
    const { source } = open(pages, [{ status: 200, body: { items: [] } }]);
    const e = await failureOf(collect(source, { v: 1, s: { since: 'x' } }));
    assert.equal(e.where, 'state');
  });

  it('an answer of the wrong shape is bad_response (D6)', async () => {
    const { source } = open(pages, [{ status: 200, body: { nope: 1 } }]);
    const e = await failureOf(collect(source));
    assert.equal(classOf(e), 'bad_response');
  });

  it('spaces requests by the connector pace_ms', async () => {
    const { source, sleeps } = open({ ...pages, pace_ms: 100 }, [
      { status: 200, body: { items: [{ id: 'a', t: 1 }, { id: 'b', t: 2 }] } },
      { status: 200, body: { items: [{ id: 'c', t: 3 }] } },
    ]);
    await collect(source);
    assert.deepEqual(sleeps, [100]);
  });
});

describe('api source: job flow (D7, G4, L2)', () => {
  it('saves the job id with no rows, then polls the same job and checkpoints the result (D7)', async () => {
    const { source, calls, sleeps } = open(crawl, [
      { status: 200, body: { id: 'j1' } },
      { status: 200, body: { status: 'scraping' } },
      { status: 200, body: { status: 'completed', items: [{ id: 'p1', t: 1 }] } },
    ]);
    const batches = await collect(source);
    assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), ['POST /crawl', 'GET /crawl/j1', 'GET /crawl/j1']);
    assert.deepEqual(batches, [
      { rows: [], refs: [], cursorAfter: { v: 1, s: { job: 'j1' } } },
      { rows: [{ id: 'p1', t: 1 }], refs: ['p1'], cursorAfter: { v: 1, s: { job: 'j1', done: true } } },
    ]);
    assert.deepEqual(sleeps, [1000]); // the poll wait; a poll that changes nothing is not checkpointed
  });

  it('a resumed run polls the saved job and never starts a second crawl (G4)', async () => {
    const { source, calls } = open(crawl, [{ status: 200, body: { status: 'completed', items: [] } }]);
    await collect(source, { v: 1, s: { job: 'j1' } });
    assert.deepEqual(calls.map((c) => c.method), ['GET']);
    assert.match(calls[0]!.url, /\/crawl\/j1$/);
  });

  it('never sends a billable request twice when its answer is lost (L2)', async () => {
    const { source, calls } = open(crawl, ['network']);
    const e = await failureOf(collect(source));
    assert.equal(classOf(e), 'outcome_unknown');
    assert.equal(calls.length, 1);
  });

  it('dry run sends free requests only, and stops before a billable one (D5)', async () => {
    const { source, calls } = open(crawl, [{ status: 200, body: { id: 'j1' } }]);
    const e = await failureOf(collect(source, null, true));
    assert.equal(classOf(e), 'billable_dry_run');
    assert.equal(calls.length, 0);
  });

  it('check sends only the connector probe, and that probe is free', async () => {
    const { source, calls } = open(crawl, [{ status: 200 }]);
    assert.equal(await source.check?.(), null);
    assert.deepEqual(calls.map((c) => c.method), ['GET']);
  });

  it('counts requests and waits, and adds the connector counters to the summary (D6)', async () => {
    const { source } = open(crawl, [
      { status: 200, body: { id: 'j1' } },
      { status: 200, body: { status: 'completed', items: [] } },
    ]);
    await collect(source);
    assert.deepEqual(source.stats?.(), { requests: 2, waited_ms: 0, credits_used: 1 });
  });
});

describe('api client: retries and pacing (D3)', () => {
  it('pauses for Retry-After and repeats without using a try', async () => {
    const { source, sleeps, calls } = open(pages, [
      { status: 429, headers: { 'retry-after': '2' } },
      { status: 200, body: { items: [] } },
    ]);
    await collect(source);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  it('fails rate_limited when one request is paused past the cap', async () => {
    const { source, calls } = open(pages, [{ status: 429, headers: { 'retry-after': '700' } }], { retry: { pause_cap_ms: 600_000 } });
    const e = await failureOf(collect(source));
    assert.equal(classOf(e), 'rate_limited');
    assert.equal(calls.length, 1);
  });

  it('backs off without Retry-After and fails rate_limited past the total pause cap', async () => {
    const { source, calls } = open(pages, [{ status: 529 }], { retry: { base_ms: 1000, cap_ms: 30_000, pause_cap_ms: 1500 }, random: () => 1 });
    const e = await failureOf(collect(source));
    assert.equal(classOf(e), 'rate_limited');
    assert.equal(calls.length, 2); // pauses of 1000 ms, then 2000 ms, which passes the 1500 ms cap
  });

  it('retries a 5xx or a network error on a repeatable request, and succeeds', async () => {
    const { source, calls } = open(pages, ['network', { status: 200, body: { items: [{ id: 'a', t: 1 }] } }]);
    const batches = await collect(source);
    assert.equal(batches.length, 1);
    assert.equal(calls.length, 2);
  });

  it('gives up as upstream after the configured tries', async () => {
    const { source, calls } = open(pages, [{ status: 500 }], { retry: { tries: 3 } });
    const e = await failureOf(collect(source));
    assert.equal(classOf(e), 'upstream');
    assert.equal(calls.length, 3);
  });

  it('maps each refusal status to its class at once (D3, D6)', async () => {
    const cases: [number, string][] = [[400, 'bad_response'], [401, 'auth'], [402, 'quota'], [403, 'forbidden'], [404, 'forbidden']];
    for (const [status, cls] of cases) {
      const { source, calls } = open(pages, [{ status }]);
      assert.equal(classOf(await failureOf(collect(source))), cls, `status ${status}`);
      assert.equal(calls.length, 1, `status ${status} is not retried`);
    }
  });

  it('lets a connector name the class of a status (D6 job_expired)', async () => {
    const { source } = open({ ...pages, classify: (a) => (a.status === 404 ? 'job_expired' : undefined) }, [{ status: 404 }]);
    assert.equal(classOf(await failureOf(collect(source))), 'job_expired');
  });

  it('never puts the token, the URL or its query in a failure message (G2, L1)', async () => {
    const { source } = open(pages, [{ status: 401 }]);
    const e = await failureOf(collect(source));
    const text = `${e.message} ${JSON.stringify(e.details)}`;
    assert.ok(!text.includes(TOKEN));
    assert.ok(!text.includes('since='));
  });

  it('never logs the token in a network error message either (G2)', async () => {
    const { source } = open(pages, ['network']);
    const e = await failureOf(collect(source));
    assert.ok(!`${e.message}`.includes(TOKEN));
  });
});

describe('api source: config and settings (D1, D2)', () => {
  const write = (yaml: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-api-'));
    writeFileSync(join(dir, 'c.yaml'), yaml);
    return { dir, path: join(dir, 'c.yaml') };
  };
  const yaml = (settings: string, connector = 'fake') =>
    `jobs:\n  - name: pages\n    source: { type: api, connector: ${connector}, token_env: TOKEN, settings: ${settings} }\n    target: { type: cosmos, base_url: http://127.0.0.1:1, org: o, table: t }\n`;

  it('rejects an unknown connector name, with exit code 2', () => {
    const { dir, path } = write(yaml('{}', 'nope'));
    try {
      assert.throws(() => loadConfig(path), (e: unknown) => e instanceof OrbitError && e.where === 'config' && /unknown connector 'nope'/.test(e.message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks settings against the connector schema and rejects keys it does not declare (D1)', () => {
    CONNECTORS.fake = pages as Connector;
    const bad = write(yaml('{ bogus: 1 }'));
    const good = write(yaml('{ page: 5 }'));
    try {
      assert.throws(() => loadConfig(bad.path), (e: unknown) => e instanceof OrbitError && /Unrecognized key/.test(e.message));
      const loaded = loadConfig(good.path).jobs[0]!;
      assert.equal(loaded.source.type, 'api');
    } finally {
      delete CONNECTORS.fake;
      rmSync(bad.dir, { recursive: true, force: true });
      rmSync(good.dir, { recursive: true, force: true });
    }
  });

  it('a cursor stored under another connector version is not replayed (D4)', async () => {
    const { source, calls } = open(otherVersion, [{ status: 200, body: { items: [] } }]);
    await collect(source, { v: 1, s: { since: 5 } });
    assert.match(calls[0]!.url, /since=0$/);
  });
});

afterAll(() => {
  delete CONNECTORS.fake;
});
