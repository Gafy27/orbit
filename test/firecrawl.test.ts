import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { apiSource, type ApiConfig } from '../src/sources/api.ts';
import { loadConfig, type Job } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import type { Batch, Json } from '../src/source.ts';

// P4.3. The real registry entry (`firecrawl`) runs through the real API source and client. Only the network is faked:
// a scripted `fetch` answers in order, and a fake clock records every pause.

const TOKEN = 'fc-secret-token-value';
const env = { FIRECRAWL_KEY: TOKEN };
const job = { name: 'docs_site' } as Job;
const API = 'https://api.firecrawl.dev/v2';

const cfgWith = (settings: Record<string, unknown>): ApiConfig =>
  ({ type: 'api', connector: 'firecrawl', token_env: 'FIRECRAWL_KEY', settings }) as ApiConfig;

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';
function scripted(replies: Reply[]) {
  const calls: { method: string; url: string; auth: string | undefined; body: Json | undefined }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      method: init.method ?? 'GET',
      url,
      auth: headers.Authorization,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const r = replies.length > 1 ? replies.shift()! : replies[0]!;
    if (r === 'network') throw new TypeError(`fetch failed for ${url}`);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

function open(settings: Record<string, unknown>, replies: Reply[]) {
  const sleeps: number[] = [];
  const f = scripted(replies);
  const source = apiSource(job, cfgWith(settings), env, {
    fetch: f.fetch,
    retry: { base_ms: 1, cap_ms: 5 },
    sleep: async (ms: number) => void sleeps.push(ms),
    now: () => 0,
    random: () => 0,
  });
  return { source, calls: f.calls, sleeps };
}

// Runs the source to its end or its first failure. Batches yielded before a failure are still returned.
async function drain(source: ReturnType<typeof open>['source'], after: Json | null = null) {
  const batches: Batch[] = [];
  try {
    for await (const b of source.batches(after)) batches.push(b);
    return { batches, error: undefined as OrbitError | undefined };
  } catch (e) {
    assert.ok(e instanceof OrbitError, `expected an OrbitError, got ${String(e)}`);
    return { batches, error: e };
  }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const page = (url: string, meta: Record<string, unknown> = {}) => ({
  markdown: `# ${url}`,
  metadata: { sourceURL: url, statusCode: 200, title: 'Title', ...meta },
});

// ---- settings: the schema is the contract (D1, D4, D7) ---------------------------------------------

describe('firecrawl settings (D1, D2, D4, D7)', () => {
  const rejects = (settings: Record<string, unknown>) =>
    assert.throws(() => open(settings, [{ status: 200 }]), (e: unknown) => e instanceof OrbitError && e.where === 'config');

  it('a crawl without an explicit limit is a config error, never a silent 10,000 pages (D4)', () => {
    assert.throws(
      () => open({ mode: 'crawl', url: 'https://docs.test' }, [{ status: 200 }]),
      (e: unknown) => e instanceof OrbitError && e.where === 'config' && /explicit limit/.test(e.message),
    );
  });

  it('a format outside the allowed list is a config error (D7)', () => {
    for (const format of ['screenshot', 'audio', 'video', 'images', 'changeTracking']) {
      rejects({ mode: 'scrape', urls: ['https://a.test'], formats: [format] });
    }
  });

  it('a key the mode does not declare is a config error (P4.1 D1)', () => {
    rejects({ mode: 'crawl', url: 'https://docs.test', limit: 5, urls: ['https://a.test'] });
    rejects({ mode: 'map', url: 'https://docs.test', formats: ['markdown'] }); // map has no formats
    rejects({ mode: 'scrape', urls: ['https://a.test'], limit: 5 });
  });

  it('a mode is required and must be one of the three (D1)', () => {
    rejects({ url: 'https://docs.test' });
    rejects({ mode: 'extract', url: 'https://docs.test' });
  });

  it('a trailing slash on the base address is dropped, so paths join cleanly (D2)', async () => {
    const { source, calls } = open({ mode: 'map', url: 'https://docs.test', base_url: 'https://fc.example.test/v2/' }, [
      { status: 200, body: { links: [] } },
    ]);
    await drain(source);
    assert.equal(calls[0]?.url, 'https://fc.example.test/v2/map');
  });

  it('the default formats are markdown only (D7)', async () => {
    const { source, calls } = open({ mode: 'scrape', urls: ['https://a.test/1'] }, [{ status: 200, body: { data: page('https://a.test/1') } }]);
    await drain(source);
    assert.deepEqual(calls[0]?.body, { url: 'https://a.test/1', formats: ['markdown'] });
  });

  it('a config file with a bad crawl is refused at load, with the rule named (D4)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-fc-'));
    try {
      const path = join(dir, 'orbit.config.yaml');
      writeFileSync(
        path,
        [
          'jobs:',
          '  - name: docs_site',
          '    source: { type: api, connector: firecrawl, token_env: FIRECRAWL_KEY, settings: { mode: crawl, url: "https://docs.test" } }',
          '    target: { type: cosmos, base_url: "http://127.0.0.1:8080", org: rift, table: pages }',
          '',
        ].join('\n'),
      );
      assert.throws(() => loadConfig(path), (e: unknown) => e instanceof OrbitError && e.where === 'config' && /explicit limit/.test(e.message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- scrape (D6) -------------------------------------------------------------------------------------

describe('firecrawl scrape (D6, D8)', () => {
  const urls = ['https://a.test/1', 'https://a.test/2'];

  it('posts each URL in turn, one row per page keyed by its source URL, and checkpoints after each', async () => {
    const { source, calls } = open({ mode: 'scrape', urls }, [
      { status: 200, body: { data: page(urls[0]!, { description: 'D', statusCode: 404 }) } },
      { status: 200, body: { data: page(urls[1]!) } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(
      calls.map((c) => [c.method, c.url, c.body]),
      [
        ['POST', `${API}/scrape`, { url: urls[0], formats: ['markdown'] }],
        ['POST', `${API}/scrape`, { url: urls[1], formats: ['markdown'] }],
      ],
    );
    const [first] = batches;
    assert.equal(batches.length, 2);
    assert.deepEqual(Object.keys(first!.rows[0]!).sort(), ['content_hash', 'description', 'markdown', 'source_url', 'status_code', 'title']);
    assert.equal(first!.rows[0]!.source_url, urls[0]);
    assert.equal(first!.rows[0]!.status_code, 404); // the site's own status is kept as a column (D8)
    assert.equal(first!.rows[0]!.content_hash, sha(`# ${urls[0]}`));
    assert.deepEqual(first!.cursorAfter, { v: 1, s: { phase: 'scrape', hash: sha(JSON.stringify(urls)), done: 1 } });
    assert.equal((batches[1]!.cursorAfter as { s: Json }).s, null, 'the cursor clears after the last URL, so the next run scrapes again');
  });

  it('a page without a description has no description column: nothing is padded (D8)', async () => {
    const { source } = open({ mode: 'scrape', urls: [urls[0]!] }, [{ status: 200, body: { data: page(urls[0]!) } }]);
    const { batches } = await drain(source);
    assert.equal('description' in batches[0]!.rows[0]!, false);
    assert.equal('language' in batches[0]!.rows[0]!, false);
  });

  it('resumes at the stored count of the same list (G1)', async () => {
    const after = { v: 1, s: { phase: 'scrape', hash: sha(JSON.stringify(urls)), done: 1 } };
    const { source, calls } = open({ mode: 'scrape', urls }, [{ status: 200, body: { data: page(urls[1]!) } }]);
    await drain(source, after);
    assert.equal(calls.length, 1);
    assert.equal((calls[0]?.body as { url: string }).url, urls[1]);
  });

  it('a changed URL list restarts from the first URL (D6)', async () => {
    const after = { v: 1, s: { phase: 'scrape', hash: 'an-old-list', done: 1 } };
    const { source, calls } = open({ mode: 'scrape', urls }, [{ status: 200, body: { data: page(urls[0]!) } }]);
    await drain(source, after);
    assert.equal((calls[0]?.body as { url: string }).url, urls[0]);
  });

  it('a 408 on a scrape is repeated like a 5xx, and then succeeds (D9)', async () => {
    const { source, calls } = open({ mode: 'scrape', urls: [urls[0]!] }, [
      { status: 408 },
      { status: 200, body: { data: page(urls[0]!) } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(batches.length, 1);
    assert.equal(calls.length, 2);
  });
});

// ---- map (D6, D8) ------------------------------------------------------------------------------------

describe('firecrawl map (D6, D8)', () => {
  it('lists the site links, one row per link keyed by url, with no padding', async () => {
    const { source, calls } = open({ mode: 'map', url: 'https://docs.test' }, [
      { status: 200, body: { links: [{ url: 'https://docs.test/a', title: 'A', description: 'the a page' }, { url: 'https://docs.test/b' }] } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(calls[0]?.body, { url: 'https://docs.test' });
    assert.deepEqual(batches[0]!.rows, [{ url: 'https://docs.test/a', title: 'A', description: 'the a page' }, { url: 'https://docs.test/b' }]);
    assert.deepEqual(batches[0]!.refs, ['https://docs.test/a', 'https://docs.test/b']);
    assert.equal(batches[0]!.cursorAfter && (batches[0]!.cursorAfter as { s: Json }).s, null);
  });

  it('a map is billable, so a dry run stops before it sends (D5)', async () => {
    const { source, calls } = open({ mode: 'map', url: 'https://docs.test' }, [{ status: 200, body: { links: [] } }]);
    const { error } = await drain(source, null);
    assert.equal(error, undefined);
    const dry = await (async () => {
      try {
        for await (const _ of source.batches(null, { dryRun: true })) void _;
        return undefined;
      } catch (e) {
        return e;
      }
    })();
    assert.ok(dry instanceof OrbitError);
    assert.equal(dry.details?.class, 'billable_dry_run');
    assert.equal(calls.length, 1, 'only the real run sent a request');
  });
});

// ---- crawl (D3, D5, D7, L1, L2) ----------------------------------------------------------------------

const crawlSettings = { mode: 'crawl', url: 'https://docs.test', limit: 200, includePaths: ['/docs/.*'], maxDiscoveryDepth: 2, formats: ['markdown', 'links'] };

describe('firecrawl crawl: the job flow (D3)', () => {
  it('posts the crawl once with the limit, the scope and the formats, and saves the job id before any poll (L1)', async () => {
    const { source, calls } = open(crawlSettings, [
      { status: 200, body: { success: true, id: 'job-1' } },
      { status: 200, body: { status: 'completed', data: [], next: null } },
      { status: 200, body: { errors: [], robotsBlocked: [] } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(calls[0]?.body, {
      url: 'https://docs.test',
      limit: 200,
      includePaths: ['/docs/.*'],
      maxDiscoveryDepth: 2,
      scrapeOptions: { formats: ['markdown', 'links'] },
    });
    assert.equal(calls[0]?.method, 'POST');
    assert.deepEqual(batches[0], { rows: [], refs: [], cursorAfter: { v: 1, s: { phase: 'poll', job: 'job-1', wait_ms: 5000 } } });
  });

  it('a start that fails in transit is outcome_unknown and is never sent a second time (L2, D3)', async () => {
    const { source, calls } = open(crawlSettings, ['network']);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'outcome_unknown');
    assert.equal(calls.length, 1);
  });

  it('polls with a pause that doubles to 30 s, reads the results once completed, then reads the errors once', async () => {
    const { source, calls, sleeps } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 200, body: { status: 'scraping' } },
      { status: 200, body: { status: 'scraping' } },
      { status: 200, body: { status: 'scraping' } },
      { status: 200, body: { status: 'scraping' } },
      {
        status: 200,
        body: { status: 'completed', creditsUsed: 12, next: null, data: [page('https://docs.test/a')] },
      },
      { status: 200, body: { errors: [{ url: 'https://docs.test/x' }], robotsBlocked: ['https://docs.test/private'] } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace(API, '')}`),
      ['POST /crawl', 'GET /crawl/job-1', 'GET /crawl/job-1', 'GET /crawl/job-1', 'GET /crawl/job-1', 'GET /crawl/job-1', 'GET /crawl/job-1/errors'],
    );
    assert.deepEqual(sleeps, [5000, 10000, 20000, 30000]);
    // The ramp checkpoints its pause (state changes below the cap); the results batch is the one with rows.
    const withRows = batches.filter((b) => b.rows.length > 0);
    assert.equal(withRows.length, 1);
    assert.equal(withRows[0]!.rows[0]!.source_url, 'https://docs.test/a');
    assert.equal(withRows[0]!.refs[0], 'https://docs.test/a');
    assert.deepEqual(source.stats(), { requests: 7, waited_ms: 65_000, credits_used: 12, failed_pages: 1, robots_blocked: 1 });
  });

  it('reports the credits, the failed pages and the robots-blocked pages in the summary, never as rows (D3, D9)', async () => {
    const { source } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 200, body: { status: 'completed', creditsUsed: 12, next: null, data: [page('https://docs.test/a')] } },
      { status: 200, body: { errors: [{ url: 'x' }, { url: 'y' }], robotsBlocked: ['z'] } },
    ]);
    const { batches } = await drain(source);
    assert.equal(batches.reduce((n, b) => n + b.rows.length, 0), 1, 'only the scraped page is a row');
    const stats = source.stats();
    assert.equal(stats.credits_used, 12);
    assert.equal(stats.failed_pages, 2);
    assert.equal(stats.robots_blocked, 1);
  });

  it('follows the result pages in order, checkpointing each, and clears the handle at the end', async () => {
    const next1 = `${API}/crawl/job-1?skip=1`;
    const next2 = `${API}/crawl/job-1?skip=2`;
    const { source, calls } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 200, body: { status: 'completed', next: next1, data: [page('https://docs.test/a')] } },
      { status: 200, body: { status: 'completed', next: next2, data: [page('https://docs.test/b')] } },
      { status: 200, body: { status: 'completed', next: null, data: [page('https://docs.test/c')] } },
      { status: 200, body: { errors: [], robotsBlocked: [] } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(calls[2]?.url, next1);
    assert.equal(calls[3]?.url, next2);
    assert.equal(calls[2]?.auth, `Bearer ${TOKEN}`, 'a result page is requested with the token');
    assert.deepEqual(
      batches.map((b) => (b.cursorAfter as { s: Json }).s),
      [
        { phase: 'poll', job: 'job-1', wait_ms: 5000 },
        { phase: 'page', job: 'job-1', next: next1 },
        { phase: 'page', job: 'job-1', next: next2 },
        { phase: 'errors', job: 'job-1' },
        null,
      ],
    );
  });

  it('a result link to another host is refused and never sent the token (D3)', async () => {
    const { source, calls } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 200, body: { status: 'completed', next: 'https://evil.test/steal', data: [] } },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'bad_response');
    assert.equal(calls.length, 2, 'no request went to the other host');
  });

  it('a failed crawl reads no results, clears the saved handle, and fails with upstream (D3 step 4)', async () => {
    const { source } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 200, body: { status: 'failed', creditsUsed: 3, next: 'https://api.firecrawl.dev/v2/crawl/job-1?skip=1', data: [page('https://docs.test/a')] } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error?.details?.class, 'upstream');
    assert.equal(batches.reduce((n, b) => n + b.rows.length, 0), 0, 'the partial results are not read');
    const last = batches[batches.length - 1]!;
    assert.deepEqual(last.cursorAfter, { v: 1, s: null }, 'the handle is cleared before the run fails (L1)');
    assert.equal(source.stats().credits_used, 3, 'credits are still reported');
    assert.equal(error?.message.includes(TOKEN), false);
  });

  it('a job that is gone (404 on poll) clears the handle and fails with job_expired, with no retry (D5)', async () => {
    const { source, calls } = open(crawlSettings, [
      { status: 200, body: { id: 'job-1' } },
      { status: 404, body: { success: false, error: 'not found' } },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error?.details?.class, 'job_expired');
    assert.deepEqual(batches[batches.length - 1]!.cursorAfter, { v: 1, s: null });
    assert.equal(calls.length, 2, 'the 404 is read, not retried');
  });

  it('a saved handle is polled, never started again (G1, G4)', async () => {
    const after = { v: 1, s: { phase: 'poll', job: 'job-9', wait_ms: 5000 } };
    const { source, calls } = open(crawlSettings, [
      { status: 200, body: { status: 'completed', next: null, data: [page('https://docs.test/a')] } },
      { status: 200, body: { errors: [], robotsBlocked: [] } },
    ]);
    const { error } = await drain(source, after);
    assert.equal(error, undefined);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[0]?.url, `${API}/crawl/job-9`);
    assert.equal(calls.some((c) => c.method === 'POST'), false, 'no second crawl was paid for');
  });

  it('a stored cursor from another mode is a state error, not a silent restart', async () => {
    const after = { v: 1, s: { phase: 'scrape', hash: 'x', done: 0 } };
    const { source } = open(crawlSettings, []);
    const { error } = await drain(source, after);
    assert.equal(error?.where, 'state');
  });

  it('a dry run of a crawl sends nothing, since the start is billable (D5)', async () => {
    const { source, calls } = open(crawlSettings, [{ status: 200, body: { id: 'job-1' } }]);
    let thrown: unknown;
    try {
      for await (const _ of source.batches(null, { dryRun: true })) void _;
    } catch (e) {
      thrown = e;
    }
    assert.equal((thrown as OrbitError).details?.class, 'billable_dry_run');
    assert.match((thrown as OrbitError).message, /could spend up to \{"worst_case_credits":200\}/);
    assert.equal(calls.length, 0);
  });
});

// ---- check, estimate, and the token (D4, D5, G2) -----------------------------------------------------

describe('firecrawl check and estimate (D4, D5, G2, G3)', () => {
  it('check sends only the free probe with the token, never a crawl (G3)', async () => {
    const { source, calls } = open(crawlSettings, [{ status: 200, body: { remainingCredits: 100 } }]);
    assert.equal(await source.check?.(), null);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`GET ${API}/team/credit-usage`]);
    assert.equal(calls[0]?.auth, `Bearer ${TOKEN}`);
  });

  it('the worst-case spend is the limit at one credit plus each format’s extra credits (D4)', () => {
    const spend = (settings: Record<string, unknown>) => open(settings, []).source.estimate?.();
    assert.deepEqual(spend({ mode: 'crawl', url: 'https://docs.test', limit: 200 }), { worst_case_credits: 200 });
    assert.deepEqual(spend({ mode: 'crawl', url: 'https://docs.test', limit: 200, formats: ['markdown', 'json'] }), { worst_case_credits: 1000 });
    assert.deepEqual(spend({ mode: 'scrape', urls: ['https://a.test', 'https://b.test', 'https://c.test'] }), { worst_case_credits: 3 });
    assert.deepEqual(spend({ mode: 'map', url: 'https://docs.test' }), { worst_case_credits: 1 });
  });

  it('a token is never in a failure message (G2)', async () => {
    const { source } = open({ mode: 'scrape', urls: ['https://a.test'] }, [{ status: 500 }]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'upstream');
    assert.equal(error?.message.includes(TOKEN), false);
  });
});

// ---- extract (P4.3 D6, D8): one company list per page, keyed by the `targets` table's key -----------

const listing = (companies: Record<string, unknown>[]) => ({ success: true, data: { metadata: {}, json: { companies } } });
const extractSettings = { mode: 'extract', urls: ['https://list.test/1', 'https://list.test/2'], include: 'agents?\\b|copilot' };

describe('firecrawl extract (P4.3 D6, D8)', () => {
  it('sends the JSON format with a schema generated from the company list, and no website field', async () => {
    const { source, calls } = open({ mode: 'extract', urls: ['https://list.test/1'], prompt: 'List the startups.' }, [
      { status: 200, body: listing([]) },
    ]);
    await drain(source);
    assert.equal(calls[0]?.url, `${API}/scrape`);
    const [json] = (calls[0]?.body as { formats: { type: string; schema: { properties: Record<string, unknown> }; prompt: string }[] }).formats;
    assert.equal(json?.type, 'json');
    assert.equal(json?.prompt, 'List the startups.');
    const item = (json?.schema.properties.companies as { items: { properties: Record<string, unknown> } }).items;
    assert.deepEqual(Object.keys(item.properties).sort(), ['batch', 'company', 'funding_stage', 'one_liner']);
    assert.equal('$schema' in json!.schema, false);
  });

  it('one row per company, keyed by its name, with only the fields it has (D8)', async () => {
    const { source } = open({ mode: 'extract', urls: ['https://list.test/1'] }, [
      {
        status: 200,
        body: listing([
          { company: 'Alpha', one_liner: 'Agents for ops', batch: 'W26', funding_stage: null },
          { company: 'Beta', one_liner: null, batch: null, funding_stage: 'Seed' },
        ]),
      },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(batches[0]!.rows, [
      { company: 'Alpha', one_liner: 'Agents for ops', batch: 'W26' },
      { company: 'Beta', funding_stage: 'Seed' },
    ]);
    assert.deepEqual(batches[0]!.refs, ['https://list.test/1 Alpha', 'https://list.test/1 Beta']);
  });

  it('the include rule keeps matching companies and counts the rest (the job config holds the rule)', async () => {
    const { source } = open({ ...extractSettings, urls: ['https://list.test/1'] }, [
      {
        status: 200,
        body: listing([
          { company: 'Alpha', one_liner: 'AI agents for ops' },
          { company: 'Gamma', one_liner: 'Ceramic mugs' },
          { company: 'Delta', one_liner: 'A copilot for lawyers' },
        ]),
      },
    ]);
    const { batches } = await drain(source);
    assert.deepEqual(batches[0]!.rows.map((r) => r.company), ['Alpha', 'Delta']);
    assert.equal(source.stats().skipped_by_include, 1);
  });

  it('walks the URL list one page at a time and clears after the last (D6)', async () => {
    const { source, calls } = open(extractSettings, [
      { status: 200, body: listing([{ company: 'Alpha', one_liner: 'agents' }]) },
      { status: 200, body: listing([{ company: 'Beta', one_liner: 'copilot' }]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(calls.map((c) => (c.body as { url: string }).url), ['https://list.test/1', 'https://list.test/2']);
    assert.deepEqual(batches.map((b) => (b.cursorAfter as { s: Json }).s), [
      { phase: 'scrape', hash: sha(JSON.stringify(extractSettings.urls)), done: 1 },
      null,
    ]);
  });

  it('resumes at the stored page of the same list (G1)', async () => {
    const after = { v: 1, s: { phase: 'scrape', hash: sha(JSON.stringify(extractSettings.urls)), done: 1 } };
    const { source, calls } = open(extractSettings, [{ status: 200, body: listing([]) }]);
    await drain(source, after);
    assert.equal((calls[0]?.body as { url: string }).url, 'https://list.test/2');
  });

  it('its key is the targets table key: a table keyed by company is accepted, one keyed by source_url is not (P4.2 D2)', () => {
    const { source } = open(extractSettings, []);
    const targets = { write_mode: 'upsert', key: ['company'], columns: [{ name: 'company' }] };
    assert.equal(source.tableProblem?.(targets as never), null);
    assert.match(String(source.tableProblem?.({ ...targets, key: ['source_url'] } as never)), /not the connector's key \[company\]/);
  });

  it('the worst-case spend is one credit plus the JSON format’s 4 credits per URL (D4)', () => {
    assert.deepEqual(open(extractSettings, []).source.estimate?.(), { worst_case_credits: 10 });
  });

  it('an include that is not a regular expression is a config error', () => {
    assert.throws(
      () => open({ mode: 'extract', urls: ['https://list.test/1'], include: '(' }, []),
      (e: unknown) => e instanceof OrbitError && e.where === 'config',
    );
  });

  it('a company without a name is a bad answer, never a guessed row (D6)', async () => {
    const { source } = open({ mode: 'extract', urls: ['https://list.test/1'] }, [
      { status: 200, body: listing([{ one_liner: 'no name here' }]) },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'bad_response');
  });
});
