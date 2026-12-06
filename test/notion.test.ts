import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiSource, type ApiConfig } from '../src/sources/api.ts';
import { notion } from '../src/adapters/notion/index.ts';
import { CONNECTORS } from '../src/connectors.ts';
import { OrbitError } from '../src/error.ts';
import type { Job } from '../src/config.ts';
import type { Batch, Json } from '../src/source.ts';

// P4.4. The real registry entry (`notion`) runs through the real API source and client. Only the network is faked: a
// scripted `fetch` answers in order and records every call, and a fake clock records every pause.

const TOKEN = 'ntn_secret_token_value';
const env = { NOTION_TOKEN: TOKEN };
const job = { name: 'tasks' } as Job;
const DS = '0f4c7d2e-1a2b-4c3d-8e9f-0123456789ab';
const DS_URL = `https://api.notion.com/v1/data_sources/${DS}`;
const W1 = '2026-12-02T10:00:00.000Z';
const W2 = '2026-12-02T10:01:00.000Z';

const properties = { Name: 'name', Status: 'status', Due: 'due', Done: 'done' };
const cfgWith = (settings: Record<string, unknown>): ApiConfig =>
  ({ type: 'api', connector: 'notion', token_env: 'NOTION_TOKEN', settings }) as ApiConfig;
const baseSettings = { data_source_id: DS, properties };

// The data source's schema, as Notion answers it: one entry per property, with its id and type (D6).
const schema = (extra: Record<string, unknown> = {}) => ({
  properties: {
    Name: { id: 'title', type: 'title' },
    Status: { id: 'Ab1c', type: 'status' },
    Due: { id: 'xY2z', type: 'date' },
    Done: { id: 'chk', type: 'checkbox' },
    ...extra,
  },
});

// A page as the query answers it, with the four mapped properties.
const page = (id: string, t: string, overrides: Record<string, unknown> = {}) => ({
  id,
  last_edited_time: t,
  properties: {
    Name: { type: 'title', title: [{ type: 'text', plain_text: `Task ${id}` }] },
    Status: { type: 'status', status: { name: 'Doing' } },
    Due: { type: 'date', date: { start: '2026-12-05', end: null } },
    Done: { type: 'checkbox', checkbox: false },
    ...overrides,
  },
});

const answer = (results: unknown[], extra: Record<string, unknown> = {}) => ({
  object: 'list',
  results,
  has_more: false,
  next_cursor: null,
  ...extra,
});

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { method: string; url: string; auth: string | undefined; version: string | undefined; body: Json | undefined };
function scripted(replies: Reply[]) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      method: init.method ?? 'GET',
      url,
      auth: headers.Authorization,
      version: headers['Notion-Version'],
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const r = replies.length > 1 ? replies.shift()! : replies[0]!;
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

// Runs the source to its end or to its first failure. Batches yielded before a failure are still returned.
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

const cursorOf = (watermark: string) => ({ v: 1, s: { watermark } });

// ---- settings (D1) ----------------------------------------------------------------------------

describe('notion settings (D1, D7)', () => {
  const rejects = (settings: Record<string, unknown>) =>
    assert.throws(() => open(settings, [{ status: 200 }]), (e: unknown) => e instanceof OrbitError && e.where === 'config');

  it('is registered under its name', () => {
    assert.equal(CONNECTORS.notion, notion);
  });

  it('a data source id must be a UUID', () => {
    rejects({ data_source_id: 'not-an-id', properties });
    rejects({ data_source_id: 'https://www.notion.so/workspace/0f4c7d2e', properties });
  });

  it('an unknown key is a config error (D1)', () => {
    rejects({ ...baseSettings, database_id: DS });
    rejects({ ...baseSettings, content: 'markdown' }); // D4's body option is not built (Q3 is open)
  });

  it('at least one property, and no two properties onto one column (D1)', () => {
    rejects({ data_source_id: DS, properties: {} });
    rejects({ data_source_id: DS, properties: { Name: 'name', Title: 'name' } });
  });

  it('a property may not map onto a column Orbit writes itself (D7)', () => {
    rejects({ data_source_id: DS, properties: { Name: 'page_id' } });
    rejects({ data_source_id: DS, properties: { Name: 'last_edited_time' } });
  });

  it('the table must hold every column the connector writes (P4.2 D8)', () => {
    const cols = notion.columns?.(baseSettings) ?? [];
    assert.deepEqual(cols, ['page_id', 'last_edited_time', 'name', 'status', 'due', 'done']);
  });
});

// ---- the first run (D2, D3, D5, D6, D7) ---------------------------------------------------------

describe('notion first run (D2, D3, D5, D6)', () => {
  it('reads the schema, then queries with the pinned version, the mapped ids and oldest-first order', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1)]) },
    ]);
    await drain(source);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[0]?.url, DS_URL);
    assert.equal(calls[0]?.version, '2026-12-01');
    assert.equal(calls[0]?.auth, `Bearer ${TOKEN}`);
    assert.equal(calls[1]?.method, 'POST');
    const url = new URL(calls[1]!.url);
    assert.equal(url.pathname, `/v1/data_sources/${DS}/query`);
    assert.deepEqual(url.searchParams.getAll('filter_properties'), ['title', 'Ab1c', 'xY2z', 'chk']);
    const body = calls[1]!.body as Record<string, unknown>;
    assert.deepEqual(body.sorts, [{ timestamp: 'last_edited_time', direction: 'ascending' }]);
    assert.equal(body.page_size, 100);
    assert.equal(body.start_cursor, undefined);
    // No lower bound on the first run; an upper bound at the run's start (D3).
    const filter = body.filter as { timestamp: string; last_edited_time: { on_or_before: string } };
    assert.equal(filter.timestamp, 'last_edited_time');
    assert.ok(!Number.isNaN(Date.parse(filter.last_edited_time.on_or_before)));
  });

  it('copies the mapped properties as flat values, with the page id and its edit time (D6, D7)', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1)]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(batches[0]?.rows, [
      { page_id: 'p1', last_edited_time: W1, name: 'Task p1', status: 'Doing', due: '2026-12-05', done: false },
    ]);
    assert.deepEqual(batches[0]?.refs, ['p1']);
  });

  it('the watermark is the last acknowledged page, and the batch holds no Notion cursor (D3, L1, L2)', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1), page('p2', W2)]) },
    ]);
    const { batches } = await drain(source);
    assert.deepEqual(batches[0]?.cursorAfter, cursorOf(W2));
  });

  it('an empty answer moves nothing and yields no batch', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(batches.length, 0);
  });

  it('an empty value is null, and a multi-select and a date keep their flat form (D6)', async () => {
    const { source } = open(
      { data_source_id: DS, properties: { Name: 'name', Status: 'status', Due: 'due', Done: 'done', Tags: 'tags' } },
      [
        { status: 200, body: schema({ Tags: { id: 'tg', type: 'multi_select' } }) },
        {
          status: 200,
          body: answer([
            page('p1', W1, {
              Name: { type: 'title', title: [{ plain_text: 'Ship ' }, { plain_text: 'it' }] },
              Status: { type: 'status', status: null },
              Due: { type: 'date', date: null },
              Tags: { type: 'multi_select', multi_select: [{ name: 'a' }, { name: 'b' }] },
            }),
          ]),
        },
      ],
    );
    const { batches } = await drain(source);
    assert.deepEqual(batches[0]?.rows[0], { page_id: 'p1', last_edited_time: W1, name: 'Ship it', status: null, due: null, done: false, tags: ['a', 'b'] });
  });

  it('the rich text, number, select, url, email, phone, unique id, formula and created time values are flat (D6)', async () => {
    const schemaAll = schema({
      Notes: { id: 'rt', type: 'rich_text' },
      Score: { id: 'nm', type: 'number' },
      Pick: { id: 'sel', type: 'select' },
      Site: { id: 'u', type: 'url' },
      Mail: { id: 'em', type: 'email' },
      Phone: { id: 'ph', type: 'phone_number' },
      Ticket: { id: 'uid', type: 'unique_id' },
      Calc: { id: 'fo', type: 'formula' },
      Made: { id: 'ct', type: 'created_time' },
    });
    const props = {
      Notes: { type: 'rich_text', rich_text: [{ plain_text: 'one ' }, { plain_text: 'two' }] },
      Score: { type: 'number', number: 7.5 },
      Pick: { type: 'select', select: { name: 'High' } },
      Site: { type: 'url', url: 'https://example.test' },
      Mail: { type: 'email', email: 'a@example.test' },
      Phone: { type: 'phone_number', phone_number: '+1 555 0100' },
      Ticket: { type: 'unique_id', unique_id: { prefix: 'TASK', number: 12 } },
      Calc: { type: 'formula', formula: { type: 'number', number: 3 } },
      Made: { type: 'created_time', created_time: '2026-11-30T09:00:00.000Z' },
    };
    const columns = { Notes: 'notes', Score: 'score', Pick: 'pick', Site: 'site', Mail: 'mail', Phone: 'phone', Ticket: 'ticket', Calc: 'calc', Made: 'made' };
    const { source } = open({ data_source_id: DS, properties: { Name: 'name', ...columns } }, [
      { status: 200, body: schemaAll },
      { status: 200, body: answer([page('p1', W1, props)]) },
    ]);
    const { batches } = await drain(source);
    const row = batches[0]?.rows[0];
    assert.equal(row?.notes, 'one two');
    assert.equal(row?.score, 7.5);
    assert.equal(row?.pick, 'High');
    assert.equal(row?.site, 'https://example.test');
    assert.equal(row?.mail, 'a@example.test');
    assert.equal(row?.phone, '+1 555 0100');
    assert.equal(row?.ticket, 'TASK-12');
    assert.equal(row?.calc, 3);
    assert.equal(row?.made, '2026-11-30T09:00:00.000Z');
  });

  it('a formula whose result has no flat form is left out, and the summary counts it (D6)', async () => {
    const { source } = open({ data_source_id: DS, properties: { Name: 'name', Calc: 'calc' } }, [
      { status: 200, body: schema({ Calc: { id: 'fo', type: 'formula' } }) },
      { status: 200, body: answer([page('p1', W1, { Calc: { type: 'formula', formula: { type: 'array', array: { results: [] } } } })]) },
    ]);
    const { batches } = await drain(source);
    assert.ok(!('calc' in batches[0]!.rows[0]!), 'the column is absent from the row');
    assert.equal(source.stats().values_left_out, 1);
  });
});

// ---- paging inside a run and resuming (D3, L2) ---------------------------------------------------

describe('notion paging and the watermark (D3, L2)', () => {
  it('follows next_cursor inside the run with the same filter, and never saves the cursor (L2)', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1)], { has_more: true, next_cursor: 'cursor-2' }) },
      { status: 200, body: answer([page('p2', W2)]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(batches.length, 2);
    const first = calls[1]!.body as Record<string, unknown>;
    const second = calls[2]!.body as Record<string, unknown>;
    assert.equal(second.start_cursor, 'cursor-2');
    assert.deepEqual(second.filter, first.filter, 'the continuation keeps the query it continues');
    assert.ok(!JSON.stringify(batches.map((b) => b.cursorAfter)).includes('cursor-2'));
    assert.deepEqual(batches[0]?.cursorAfter, cursorOf(W1));
    assert.deepEqual(batches[1]?.cursorAfter, cursorOf(W2));
  });

  it('a saved watermark bounds the next run from below, inclusively (D3)', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p3', '2026-12-03T08:00:00.000Z')]) },
    ]);
    await drain(source, cursorOf(W2));
    const filter = (calls[1]!.body as { filter: { and: { last_edited_time: Record<string, string> }[] } }).filter;
    assert.equal(filter.and[0]?.last_edited_time.on_or_after, W2, 'the boundary minute is read again, never skipped');
    assert.ok(filter.and[1]?.last_edited_time.on_or_before, 'the run is bounded above');
  });

  it('a run with no new pages moves the watermark by nothing', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([]) },
    ]);
    const { batches } = await drain(source, cursorOf(W2));
    assert.equal(batches.length, 0);
  });

  it('a page out of the order the query asked for is bad_response, never trusted (D3)', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p2', W2), page('p1', W1)]) },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'bad_response');
  });
});

// ---- the result cap (D3) -------------------------------------------------------------------------

describe('notion result cap (D3)', () => {
  const capped = (results: unknown[]) => answer(results, { request_status: { type: 'incomplete', reason: 'query_result_limit_reached' } });

  it('at the cap, a new query starts from the watermark reached so far', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: capped([page('p1', W1), page('p2', W2)]) },
      { status: 200, body: answer([page('p3', '2026-12-02T10:02:00.000Z')]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(batches.length, 2);
    const restart = calls[2]!.body as { filter: { and: { last_edited_time: Record<string, string> }[] }; start_cursor?: string };
    assert.equal(restart.start_cursor, undefined, 'the restarted query has no cursor');
    assert.equal(restart.filter.and[0]?.last_edited_time.on_or_after, W2);
  });

  it('when the restarted query also stops without moving, more than 10,000 pages share one time and the run fails as stuck', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: capped([page('p1', W1)]) }, // moves the watermark from W0 to W1: a restart is allowed
      { status: 200, body: capped([page('p2', W1)]) }, // the restart from W1 cannot move: stuck
    ]);
    const { error } = await drain(source, cursorOf('2026-12-02T09:00:00.000Z'));
    assert.equal(error?.details?.class, 'stuck');
    assert.equal(calls.length, 3, 'exactly one restart before the run gives up');
  });

  it('an incomplete answer for any other reason is bad_response', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([], { request_status: { type: 'incomplete', reason: 'something_new' } }) },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'bad_response');
  });
});

// ---- refused records and refused answers (D5, D6) ------------------------------------------------

describe('notion refusals (D5, D6)', () => {
  it('a relation Notion truncated refuses that page as property_truncated, and the watermark still moves past it (D6)', async () => {
    const { source } = open({ data_source_id: DS, properties: { Name: 'name', Project: 'project' } }, [
      { status: 200, body: schema({ Project: { id: 'rel', type: 'relation' } }) },
      {
        status: 200,
        body: answer([
          page('p1', W1, { Name: { type: 'title', title: [] }, Project: { type: 'relation', relation: [{ id: 'x' }], has_more: true } }),
          page('p2', W2, { Name: { type: 'title', title: [] }, Project: { type: 'relation', relation: [{ id: 'y' }], has_more: false } }),
        ]),
      },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(batches[0]?.rejected, [{ source_ref: 'p1', reason: 'property_truncated' }]);
    assert.deepEqual(batches[0]?.rows.map((r) => r.page_id), ['p2']);
    assert.deepEqual(batches[0]?.cursorAfter, cursorOf(W2));
  });

  it('a property the data source does not have is a config failure at the run start, before any query (D6)', async () => {
    const { source, calls } = open({ data_source_id: DS, properties: { Name: 'name', Owner: 'owner' } }, [{ status: 200, body: schema() }]);
    const { error } = await drain(source);
    assert.equal(error?.where, 'config');
    assert.equal(error?.details?.class, 'config');
    assert.match(error!.message, /property 'Owner' is not in the data source/);
    assert.equal(calls.length, 1, 'no query is sent');
  });

  it('a property of a type Orbit does not copy is a config failure (D6)', async () => {
    const { source } = open({ data_source_id: DS, properties: { Name: 'name', Team: 'team' } }, [
      { status: 200, body: schema({ Team: { id: 'pp', type: 'people' } }) },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'config');
    assert.match(error!.message, /type 'people'/);
  });

  it('a data source the connection cannot see is forbidden, and the message says to share it (D5)', async () => {
    const { source } = open(baseSettings, [{ status: 404, body: { object: 'error', code: 'object_not_found' } }]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'forbidden');
    assert.match(error!.message, /share the data source with the connection/);
    assert.ok(!error!.message.includes(TOKEN), 'the token never reaches an error');
  });

  it('a 403 on the query is forbidden (D5)', async () => {
    const { source } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 403, body: { code: 'restricted_resource' } },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'forbidden');
  });

  it('a 429 with public_api_request_blocked is refused at once, not paused (D5)', async () => {
    const { source, calls, sleeps } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 429, body: { code: 'rate_limited', additional_data: { rate_limit_reason: 'public_api_request_blocked' } } },
    ]);
    const { error } = await drain(source);
    assert.equal(error?.details?.class, 'forbidden');
    assert.equal(calls.length, 2, 'no retry');
    assert.ok(sleeps.every((ms) => ms <= notion.pace_ms), 'no pause beyond the pacing gap');
  });

  it('an ordinary 429 pauses for Retry-After and repeats the same query (D5)', async () => {
    const { source, calls, sleeps } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 429, body: { code: 'rate_limited' }, headers: { 'retry-after': '2' } },
      { status: 200, body: answer([page('p1', W1)]) },
    ]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.equal(batches.length, 1);
    assert.equal(calls.length, 3);
    assert.ok(sleeps.some((ms) => ms >= 2_000), 'the wait is at least the Retry-After seconds');
  });

  it('the requests are spaced by the connector’s 350 ms gap (D5)', async () => {
    const { source, sleeps } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1)], { has_more: true, next_cursor: 'c2' }) },
      { status: 200, body: answer([page('p2', W2)]) },
    ]);
    await drain(source);
    assert.equal(notion.pace_ms, 350);
    assert.ok(sleeps.length >= 1, 'the client pauses between requests');
  });
});

// ---- check (D5, D6) ----------------------------------------------------------------------------

describe('notion check (D5, D6)', () => {
  it('a data source with every listed property passes the check', async () => {
    const { source, calls } = open(baseSettings, [{ status: 200, body: schema() }]);
    assert.equal(await source.check?.(), null);
    assert.equal(calls.length, 1, 'the check sends the schema read only');
    assert.equal(calls[0]?.method, 'GET');
  });

  it('a missing property is the check’s reason, and the run is not started', async () => {
    const { source } = open({ data_source_id: DS, properties: { Name: 'name', Owner: 'owner' } }, [{ status: 200, body: schema() }]);
    assert.match((await source.check?.()) ?? '', /property 'Owner' is not in the data source/);
  });

  it('an unshared data source is the check’s reason, and names the sharing step', async () => {
    const { source } = open(baseSettings, [{ status: 404, body: { code: 'object_not_found' } }]);
    assert.match((await source.check?.()) ?? '', /share the data source with the connection/);
  });
});

// ---- the connector's own requests are free (D5) -----------------------------------------------

describe('notion requests are free (D5)', () => {
  it('a dry run reads the schema and the query, since neither is billable, and does not stop', async () => {
    const { source, calls } = open(baseSettings, [
      { status: 200, body: schema() },
      { status: 200, body: answer([page('p1', W1)]) },
    ]);
    const batches: Batch[] = [];
    for await (const b of source.batches(null, { dryRun: true })) batches.push(b);
    assert.equal(batches.length, 1);
    assert.equal(calls.length, 2);
  });
});
