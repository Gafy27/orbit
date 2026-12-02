import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { sourceCollection } from '../src/contract.ts';
import { httpSettings, openHttp } from '../src/destinations/http.ts';
import type { Env } from '../src/config.ts';
import type { Table } from '../src/destination.ts';
import type { Json, Row, Source } from '../src/source.ts';

// P7.4: the generic HTTP sink. Settings are zod; the wire format, the health probe, the acknowledgement and the dry run
// are exercised through the same CLI and loop a real job uses. Every request goes to a fake fetch, never the network.

const TOKEN = 'tok-secret-123';
const URL_ = 'https://api.example.test/v1/orders';

let dir: string;
let events: Record<string, unknown>[];
const log = (e: Record<string, unknown>) => void events.push(e);
const env = (): Env => ({
  ORBIT_CONFIG: join(dir, 'orbit.config.yaml'),
  ORBIT_STATE_DIR: join(dir, 'state'),
  SOURCE_DATABASE_URL: 'postgres://x',
  API_TOKEN: TOKEN,
});
const lastFailure = () => events.findLast((e) => e.event === 'failed');
const summary = () => events.findLast((e) => e.event === 'summary');
// Every rejected row the run wrote, across its reject files (P3.1 D3).
const rejectLines = (): Record<string, unknown>[] => {
  const folder = join(dir, 'state', 'rejects', 'orders');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap((f) =>
    readFileSync(join(folder, f), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>),
  );
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-http-'));
  events = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The job file is written as JSON, which is valid YAML: no hand-spelled flow mappings to get wrong.
const target = (extra: Record<string, unknown> = {}) => ({ type: 'http', url: URL_, auth: { kind: 'bearer', token_env: 'API_TOKEN' }, ...extra });
function writeConfig(t: Record<string, unknown> = target(), collections?: unknown[], extra: Record<string, unknown> = {}) {
  const job = { name: 'orders', source: { type: 'postgres', table: 'public.orders', key: ['id'] }, target: t, ...(collections && { collections }), ...extra };
  writeFileSync(join(dir, 'orbit.config.yaml'), JSON.stringify({ jobs: [job] }));
}

// Five rows, sent in batches of two by the fake source; the cursor is how many rows were delivered.
const ROWS: Row[] = Array.from({ length: 5 }, (_, id) => ({ id, name: `n${id}` }));
const rowsSource = (rows: Row[] = ROWS): Source => ({
  catalog: () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })],
  async *batches(after: Json | null) {
    for (let at = typeof after === 'number' ? after : 0; at < rows.length; at += 2) {
      const part = rows.slice(at, at + 2);
      yield { rows: part, refs: part.map((r) => `row:${String(r.id)}`), cursorAfter: at + part.length };
    }
  },
});

// A fake network. Each call is recorded; `respond` decides the answer from the call's number.
interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  redirect?: string;
}
function network(respond: (call: Call, n: number) => Response = () => new Response('', { status: 201 })) {
  const calls: Call[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const call = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
      redirect: init?.redirect,
    };
    calls.push(call);
    return respond(call, calls.length);
  };
  return { fetch: fake as typeof globalThis.fetch, calls };
}

const run = (args: string[], fetch: typeof globalThis.fetch, rows?: Row[], extra: Record<string, unknown> = {}) =>
  main(args, { env: env(), log, fetch, openSource: () => rowsSource(rows), ...extra });

const state = () => JSON.parse(readFileSync(join(dir, 'state', 'orders.json'), 'utf8')) as { cursor: number };

// ---- settings: zod is the only place these rules are written (P7.4 D1) -----------

describe('http settings are a zod schema (P7.4 D1)', () => {
  const base = { type: 'http', url: URL_ };

  it('applies the defaults: POST, json_array, 1000 records, one mebibyte, and 200, 201 or 204 as success', () => {
    const s = httpSettings.parse(base);
    assert.equal(s.method, 'POST');
    assert.equal(s.body, 'json_array');
    assert.equal(s.max_rows, 1000);
    assert.equal(s.max_bytes, 1024 * 1024);
    assert.deepEqual(s.success_status, [200, 201, 204]);
    assert.equal(s.health, undefined);
  });

  it('accepts https, and http only to a loopback address', () => {
    assert.ok(httpSettings.safeParse({ ...base, url: 'http://127.0.0.1:8080/x' }).success);
    assert.ok(httpSettings.safeParse({ ...base, url: 'http://localhost/x' }).success);
    assert.equal(httpSettings.safeParse({ ...base, url: 'http://api.example.test/x' }).success, false);
  });

  it('refuses credentials in the URL: the secret is named by an auth environment variable instead', () => {
    const r = httpSettings.safeParse({ ...base, url: 'https://user:pw@api.example.test/x' });
    assert.equal(r.success, false);
    assert.match(JSON.stringify(r.error?.issues), /no credentials in the URL/);
  });

  it('refuses Authorization as a static header, whatever its case; a static Content-Type is allowed (P7.6 D1)', () => {
    assert.equal(httpSettings.safeParse({ ...base, headers: { authorization: 'x' } }).success, false);
    assert.ok(httpSettings.safeParse({ ...base, headers: { 'Content-Type': 'application/vnd.api+json' } }).success);
    assert.ok(httpSettings.safeParse({ ...base, headers: { 'X-Api-Version': '2' } }).success);
  });

  it('refuses a health URL on another origin: the token is sent to it', () => {
    const r = httpSettings.safeParse({ ...base, health: { url: 'https://other.example.test/health' } });
    assert.equal(r.success, false);
    assert.match(JSON.stringify(r.error?.issues), /same origin as url/);
    assert.ok(httpSettings.safeParse({ ...base, health: { url: `${URL_}/health` } }).success);
  });

  it('refuses a body mode, a method, a success status or a key that is not in the schema', () => {
    assert.equal(httpSettings.safeParse({ ...base, body: 'xml' }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, method: 'DELETE' }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, success_status: [301] }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, auth: 'bearer' }).success, false);
  });
});

// ---- check: a health GET at most, never a write (P7.4 D3) ---------------------

describe('check and describe (P7.4 D3, D5)', () => {
  it('GETs the health URL with the bearer token, prints the redacted target, and sends no write', async () => {
    writeConfig(target({ health: { url: 'https://api.example.test/health' } }));
    const net = network(() => new Response('ok', { status: 200 }));
    assert.equal(await run(['check'], net.fetch), 0);
    assert.equal(net.calls.length, 1);
    assert.equal(net.calls[0]?.method, 'GET');
    assert.equal(net.calls[0]?.url, 'https://api.example.test/health');
    assert.equal(net.calls[0]?.headers.authorization, `Bearer ${TOKEN}`);
    const check = events.find((e) => e.event === 'check');
    assert.equal(check?.supported, true);
    assert.deepEqual(check?.declaration, { accepts: ['records'], sync_modes: ['append', 'append_dedup'] }); // the idempotency header is on by default (P7.6 D4)
    assert.equal(check?.url, URL_);
    assert.equal(check?.method, 'POST');
    assert.equal(check?.body, 'json_array');
    assert.equal(check?.health, 'ok');
  });

  it('an unhealthy endpoint fails check with exit 1, and nothing is written', async () => {
    writeConfig(target({ health: { url: 'https://api.example.test/health' } }));
    const net = network(() => new Response('down', { status: 503 }));
    assert.equal(await run(['check'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
    assert.equal(net.calls[0]?.method, 'GET');
    assert.equal(lastFailure()?.where, 'destination');
    assert.match(String(lastFailure()?.error), /health check GET https:\/\/api\.example\.test\/health -> 503/);
  });

  it('with no health URL, check sends nothing and is healthy by default', async () => {
    writeConfig(target());
    const net = network();
    assert.equal(await run(['check'], net.fetch), 0);
    assert.equal(net.calls.length, 0);
    assert.equal(events.find((e) => e.event === 'check')?.health, 'not_configured');
  });

  it('a health URL on another origin is refused at load, exit 2, before any request', async () => {
    writeConfig(target({ health: { url: 'https://other.example.test/health' } }));
    const net = network();
    assert.equal(await run(['check'], net.fetch), 2);
    assert.equal(net.calls.length, 0);
  });

  it('sends no Authorization header when auth is none', async () => {
    writeConfig(target({ auth: { kind: 'none' }, health: { url: 'https://api.example.test/health' } }));
    const net = network(() => new Response('', { status: 200 }));
    await run(['check'], net.fetch);
    assert.equal(net.calls[0]?.headers.authorization, undefined);
  });
});

// ---- run: the same Write path under run and serve (P7.4 D4) -------------------

describe('a run posts records and checkpoints after each acknowledged request (P7.4 D1, D4)', () => {
  it('json_array: one POST per batch with a JSON array body, the token and the content type, and the cursor moves', async () => {
    writeConfig(target());
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.deepEqual(net.calls.map((c) => c.method), ['POST', 'POST', 'POST']);
    assert.deepEqual(net.calls.map((c) => (JSON.parse(c.body) as unknown[]).length), [2, 2, 1]);
    assert.deepEqual(JSON.parse(net.calls[0]?.body ?? 'null'), [{ id: 0, name: 'n0' }, { id: 1, name: 'n1' }]);
    assert.equal(net.calls[0]?.headers['content-type'], 'application/json');
    assert.equal(net.calls[0]?.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(state().cursor, 5);
    assert.equal(summary()?.rows_sent, 5);
  });

  it('the bearer token never appears in any log line', async () => {
    writeConfig(target());
    const net = network(() => new Response('', { status: 503 }));
    await run(['run'], net.fetch, undefined, { retry: { tries: 1, base_ms: 0, cap_ms: 0 } });
    assert.equal(JSON.stringify(events).includes(TOKEN), false);
  });

  it('per_record: one POST per record, each body one object', async () => {
    writeConfig(target({ body: 'per_record' }));
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(net.calls.length, 5);
    assert.deepEqual(JSON.parse(net.calls[4]?.body ?? 'null'), { id: 4, name: 'n4' });
  });

  it('ndjson: one POST per batch, one JSON object per line, with the ndjson content type', async () => {
    writeConfig(target({ body: 'ndjson' }));
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(net.calls.length, 3);
    assert.equal(net.calls[0]?.headers['content-type'], 'application/x-ndjson');
    assert.equal(net.calls[0]?.body, '{"id":0,"name":"n0"}\n{"id":1,"name":"n1"}\n');
  });

  it('a 5xx is retried after its Retry-After, then acknowledged', async () => {
    writeConfig(target());
    const net = network((_c, n) => (n === 1 ? new Response('', { status: 503, headers: { 'Retry-After': '0' } }) : new Response('', { status: 201 })));
    assert.equal(await run(['run'], net.fetch, undefined, { retry: { base_ms: 0, cap_ms: 0 } }), 0);
    assert.equal(net.calls.length, 4); // the refused-for-now batch, then the three batches
    assert.equal(summary()?.retries, 1);
    assert.equal(state().cursor, 5);
  });

  it('a 2xx outside success_status is not an acknowledgement: refused, its rows rejected, and the cursor stays (P7.7 D1, D3)', async () => {
    writeConfig(target());
    const net = network(() => new Response('', { status: 202 }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(summary()?.rows_rejected, 2);
    assert.equal(net.calls.length, 1); // a refusal is final: no retry
    assert.equal(existsSync(join(dir, 'state', 'orders.json')), false);
    assert.deepEqual(rejectLines().map((r) => [r.code, r.hint]), [['not_success', 'success_status is 200, 201, 204'], ['not_success', 'success_status is 200, 201, 204']]);
  });

  it('under skip, a 202 batch is rejected and the run goes on: the cursor moves past skipped rows (P3.1 D3, P7.7 D3)', async () => {
    writeConfig(target(), undefined, { max_rejects_per_run: 10 });
    const net = network(() => new Response('', { status: 202 }));
    assert.equal(await run(['run'], net.fetch), 1); // rejects still fail the run, so it is never silent
    assert.equal(net.calls.length, 3);
    assert.equal(summary()?.rows_rejected, 5);
    assert.equal(state().cursor, 5);
  });

  it('a stop run sends no request after the first refusal: the rest of the batch is not written past the failure (P7.7 D3)', async () => {
    writeConfig(target({ body: 'per_record' }));
    const net = network((_c, n) => new Response('', { status: n === 2 ? 422 : 201 }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 2); // row 0 acknowledged, row 1 refused, then nothing
    assert.equal(summary()?.rows_rejected, 1);
    assert.equal(existsSync(join(dir, 'state', 'orders.json')), false);
  });

  it('a skip run keeps sending per_record requests after one refusal, within max_rejects_per_run (P7.7 D3)', async () => {
    writeConfig(target({ body: 'per_record' }), undefined, { max_rejects_per_run: 1 });
    const net = network((_c, n) => new Response('', { status: n === 2 ? 422 : 201 }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 5);
    assert.equal(summary()?.rows_rejected, 1);
    assert.equal(state().cursor, 5);
  });

  it('408 is transient: retried, then acknowledged (P7.7 D2)', async () => {
    writeConfig(target());
    const net = network((_c, n) => new Response('', { status: n === 1 ? 408 : 201 }));
    assert.equal(await run(['run'], net.fetch, undefined, { retry: { base_ms: 0, cap_ms: 0 } }), 0);
    assert.equal(net.calls.length, 4);
    assert.equal(state().cursor, 5);
  });

  it('409 is permanent by default, so a business conflict does not spin (P7.7 D2)', async () => {
    writeConfig(target());
    const net = network(() => new Response(JSON.stringify({ code: 'exists' }), { status: 409 }));
    assert.equal(await run(['run'], net.fetch, undefined, { retry: { base_ms: 0, cap_ms: 0 } }), 1);
    assert.equal(net.calls.length, 1);
  });

  it('409 is retried when the operator lists it, and when its body says retryable (P7.7 D2)', async () => {
    writeConfig(target({ retry: { status: [409] } }));
    const listed = network((_c, n) => new Response('', { status: n === 1 ? 409 : 201 }));
    assert.equal(await run(['run'], listed.fetch, undefined, { retry: { base_ms: 0, cap_ms: 0 } }), 0);
    writeConfig(target());
    const hinted = network((_c, n) => new Response(JSON.stringify({ retryable: 'yes' }), { status: n === 1 ? 409 : 201 }));
    assert.equal(await run(['run'], hinted.fetch, undefined, { retry: { base_ms: 0, cap_ms: 0 } }), 0);
  });

  it('a 3xx is never followed or retried: it is refused at once (P7.5 D1, P7.7 D2)', async () => {
    writeConfig(target());
    const net = network(() => new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
    assert.equal(rejectLines()[0]?.code, '302');
  });

  it('a retry that would wait past max_elapsed_ms gives up at once, with no sleep: the job fails and the cursor stays (P7.7 D2)', async () => {
    writeConfig(target({ retry: { max_elapsed_ms: 1000 } }));
    const net = network(() => new Response('', { status: 429, headers: { 'Retry-After': '60' } }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
    assert.match(String(lastFailure()?.error), /gave up after 1 tries/);
    assert.equal(existsSync(join(dir, 'state', 'orders.json')), false);
  });

  it('202 is acknowledged once the operator lists it in success_status', async () => {
    writeConfig(target({ success_status: [200, 201, 202, 204] }));
    const net = network(() => new Response('', { status: 202 }));
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(state().cursor, 5);
  });

  it('a refused request (4xx) rejects its rows; with max_rejects_per_run 0 the run fails and the cursor stays', async () => {
    writeConfig(target());
    const net = network(() => new Response(JSON.stringify({ code: 'invalid', message: 'no' }), { status: 422 }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(summary()?.rows_rejected, 2);
    assert.equal(summary()?.exit_code, 1);
    assert.equal(net.calls.length, 1); // a refusal is final: no retry
    assert.equal(existsSync(join(dir, 'state', 'orders.json')), false);
  });

  it('a collection path joins the job URL and stays on its origin', async () => {
    writeConfig(target(), [{ name: 'orders', target: 'v2/items' }]);
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(net.calls[0]?.url, 'https://api.example.test/v1/orders/v2/items');
  });

  it('a collection target that leaves the job origin is a config error, exit 2, and nothing is sent', async () => {
    writeConfig(target(), [{ name: 'orders', target: 'https://elsewhere.example/steal' }]);
    const net = network();
    assert.equal(await run(['run'], net.fetch), 2);
    assert.equal(net.calls.length, 0);
    assert.equal(lastFailure()?.where, 'config');
    assert.match(String(lastFailure()?.error), /leaves https:\/\/api\.example\.test/);
  });
});

// ---- the planner is pure: split by records, bytes and body mode (P7.6 D3) -------

describe('a batch is split into requests within max_rows and max_bytes (P7.6 D3)', () => {
  const item = (id: number, name = `n${id}`) => ({ row: { id, name }, source_ref: `row:${id}` });
  const dest = (over: Record<string, unknown>) => openHttp(httpSettings.parse({ type: 'http', url: URL_, ...over }), {});
  // The planner does not read the table: an HTTP target has no schema to describe (P7.4 D5).
  const table: Table = { key: [], declaration: { accepts: ['records'], sync_modes: ['append'] }, max_batch: { rows: 1000, bytes: 1_000_000 } };

  it('splits by max_rows, and by max_bytes, in order', () => {
    const plan = dest({ max_rows: 2 }).plan(table, [item(0), item(1), item(2)], 'append');
    assert.deepEqual(plan.requests.map((r) => r.length), [2, 1]);
  });

  it('a record that cannot fit in max_bytes alone is rejected as row_too_large, never cut', () => {
    const plan = dest({ max_bytes: 60 }).plan(table, [item(1), item(2, 'y'.repeat(100)), item(3)], 'append');
    assert.deepEqual(plan.rejected, [{ source_ref: 'row:2', reason: 'row_too_large' }]);
    assert.deepEqual(plan.requests.flat().map((i) => i.source_ref), ['row:1', 'row:3']);
  });

  it('per_record plans one request per record whatever max_rows says', () => {
    const plan = dest({ body: 'per_record', max_rows: 1000 }).plan(table, [item(1), item(2)], 'append');
    assert.equal(plan.requests.length, 2);
  });

  it('the plan reports each request as it would be sent: method, redacted URL, header names and exact bytes', () => {
    const plan = dest({ url: `${URL_}?source=rift` }).plan(table, [item(1)], 'append');
    assert.deepEqual(plan.details, [
      {
        method: 'POST',
        url: URL_,
        headers: ['Content-Type', 'Idempotency-Key'],
        body: 'json_array',
        bytes: Buffer.byteLength(JSON.stringify([{ id: 1, name: 'n1' }])),
      },
    ]);
  });
});

// ---- dry run: sends nothing, and shows what would go out (P7.4 D3) --------------

describe('a dry run sends no write (P7.4 D3)', () => {
  it('sends nothing, and the preview shows method, redacted URL, header names and bytes per request', async () => {
    writeConfig(target({ url: `${URL_}?source=rift` }));
    const net = network();
    assert.equal(await run(['run', '--dry-run'], net.fetch), 0);
    assert.equal(net.calls.length, 0);
    const preview = events.find((e) => e.event === 'dry_run');
    const requests = preview?.requests as { method: string; url: string; headers: string[]; bytes: number }[];
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.url, URL_); // the query string is never logged
    assert.deepEqual(requests[0]?.headers, ['Content-Type', 'Idempotency-Key', 'Authorization']); // names only, never the token
    assert.equal(requests[0]?.bytes, Buffer.byteLength(JSON.stringify([{ id: 0, name: 'n0' }, { id: 1, name: 'n1' }])));
    assert.equal(JSON.stringify(events).includes(TOKEN), false);
  });

  it('with a health URL, a dry run sends only that GET', async () => {
    writeConfig(target({ health: { url: 'https://api.example.test/health' } }));
    const net = network(() => new Response('', { status: 200 }));
    assert.equal(await run(['run', '--dry-run'], net.fetch), 0);
    assert.deepEqual(net.calls.map((c) => c.method), ['GET']);
  });
});

// ---- auth kinds: each sends what its settings name, and a secret is never in config (P7.5 D2, D3) ---------------

describe('auth kinds send exactly what their settings name (P7.5 D2, D3)', () => {
  it('api_key sends the key under the header the operator named, and no Authorization', async () => {
    writeConfig(target({ auth: { kind: 'api_key', header: 'X-Api-Key', key_env: 'API_TOKEN' } }));
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(net.calls[0]?.headers['x-api-key'], TOKEN);
    assert.equal(net.calls[0]?.headers.authorization, undefined);
  });

  it('basic sends RFC 7617 Basic from a user and a password', async () => {
    writeConfig(target({ auth: { kind: 'basic', user_env: 'API_USER', password_env: 'API_TOKEN' } }));
    const net = network();
    assert.equal(await run(['run'], net.fetch, undefined, { env: { ...env(), API_USER: 'orbit' } }), 0);
    assert.equal(net.calls[0]?.headers.authorization, `Basic ${Buffer.from(`orbit:${TOKEN}`).toString('base64')}`);
  });

  it('a named variable that is not set is a config error, exit 2, and nothing is sent', async () => {
    writeConfig(target({ auth: { kind: 'bearer', token_env: 'NOT_SET_ANYWHERE' } }));
    const net = network();
    assert.equal(await run(['run'], net.fetch), 2);
    assert.equal(net.calls.length, 0);
    assert.match(String(lastFailure()?.error), /NOT_SET_ANYWHERE/);
  });

  it('a literal secret in the job file is refused at load, exit 2', async () => {
    writeConfig(target({ auth: { kind: 'bearer', token: TOKEN } }));
    assert.equal(await run(['check'], network().fetch), 2);
  });

  it('a 401 on a static credential is final: nothing is renewed, and the run fails', async () => {
    writeConfig(target());
    const net = network(() => new Response('', { status: 401 }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
  });
});

// ---- placeholders: a value from one record fills the path or a header (P7.5 D1, D4) -----------------------------

describe('path and header placeholders fill from one record (P7.5 D1, D4)', () => {
  it('per_record: a placeholder in the path is the record value, percent-encoded', async () => {
    writeConfig(target({ url: `${URL_}/{name}`, body: 'per_record' }));
    const net = network();
    assert.equal(await run(['run'], net.fetch, [{ id: 1, name: 'a b/c' }]), 0);
    assert.equal(net.calls[0]?.url, `${URL_}/a%20b%2Fc`);
  });

  it('per_record: a placeholder in a non-secret header fills from the same record', async () => {
    writeConfig(target({ url: `${URL_}/{id}`, body: 'per_record', headers: { 'X-Order-Id': '{id}' } }));
    const net = network();
    assert.equal(await run(['run'], net.fetch), 0);
    assert.equal(net.calls[1]?.url, `${URL_}/1`);
    assert.equal(net.calls[1]?.headers['x-order-id'], '1');
  });

  it('a record with no value for its placeholder is rejected, not sent, and the run goes on past it', async () => {
    writeConfig(target({ url: `${URL_}/{id}`, body: 'per_record' }), undefined, { max_rejects_per_run: 1 });
    const net = network();
    // A run that skipped any row still fails (P3.1 D3), so the exit is 1; the cursor still moves past the skipped record.
    assert.equal(await run(['run'], net.fetch, [{ id: 1, name: 'a' }, { name: 'no id' }, { id: 3, name: 'c' }]), 1);
    assert.deepEqual(net.calls.map((c) => c.url), [`${URL_}/1`, `${URL_}/3`]);
    assert.equal(summary()?.rows_rejected, 1);
    assert.equal(state().cursor, 3);
  });

  it('a placeholder outside per_record is a config error at load, exit 2', async () => {
    writeConfig(target({ url: `${URL_}/{id}` }));
    const net = network();
    assert.equal(await run(['check'], net.fetch), 2);
    assert.equal(net.calls.length, 0);
  });

  it('a placeholder in the scheme, host or port is refused, and so is a brace that is not a field name', () => {
    assert.equal(httpSettings.safeParse({ type: 'http', url: 'https://{host}/x', body: 'per_record' }).success, false);
    assert.equal(httpSettings.safeParse({ type: 'http', url: 'https://api.example.test:{port}/x', body: 'per_record' }).success, false);
    assert.equal(httpSettings.safeParse({ type: 'http', url: `${URL_}/{ id }`, body: 'per_record' }).success, false);
  });

  it('a header value with a brace that is not a field name is refused, as it is in a URL', () => {
    assert.equal(httpSettings.safeParse({ type: 'http', url: URL_, body: 'per_record', headers: { 'X-A': '{1x}' } }).success, false);
    assert.equal(httpSettings.safeParse({ type: 'http', url: URL_, body: 'per_record', headers: { 'X-A': '{id}' } }).success, true);
  });

  it('a health URL has no record, so it takes no placeholder', () => {
    assert.equal(httpSettings.safeParse({ type: 'http', url: URL_, health: { url: `${URL_}/{id}` } }).success, false);
  });
});

// ---- redirects are never followed (P7.5 D1) --------------------------------------------------------------------

describe('a redirect is never followed (P7.5 D1)', () => {
  it('a 307 on write is a refusal: one request goes out, with redirect set to manual, and the run fails', async () => {
    writeConfig(target());
    const net = network(() => new Response('', { status: 307, headers: { Location: 'https://elsewhere.example.test/steal' } }));
    assert.equal(await run(['run'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
    assert.equal(net.calls[0]?.redirect, 'manual');
  });

  it('a redirect on the health URL fails check', async () => {
    writeConfig(target({ health: { url: 'https://api.example.test/health' } }));
    const net = network(() => new Response('', { status: 302, headers: { Location: 'https://elsewhere.example.test/' } }));
    assert.equal(await run(['check'], net.fetch), 1);
    assert.equal(net.calls.length, 1);
  });
});

// ---- oauth, client credentials (P7.5 D2): one token per grant, renewed once after a 401 -------------------------

let grants = 0;
const uniqueTokenUrl = () => `https://auth.grant-${++grants}.example.test/token`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const OAUTH_ENV = { API_CLIENT_ID: 'cid', API_CLIENT_SECRET: 'csec-456' };
const oauthTarget = (tokenUrl: string) =>
  target({
    auth: {
      kind: 'oauth',
      grant: 'client_credentials',
      token_url: tokenUrl,
      scope: 'orders:write',
      client_id_env: 'API_CLIENT_ID',
      client_secret_env: 'API_CLIENT_SECRET',
    },
  });
// A fake network with a token endpoint. Token calls go to `tokenUrl`; every other call is a write answered by `write`.
function oauthNet(
  tokenUrl: string,
  write: (call: Call) => Response,
  token: (n: number) => Response = (n) => json({ access_token: `tok-${n}`, token_type: 'Bearer', expires_in: 3600 }),
) {
  let tokens = 0;
  return network((call) => (call.url === tokenUrl ? token(++tokens) : write(call)));
}
const oauthRun = (net: ReturnType<typeof network>, extra: Record<string, unknown> = {}) =>
  run(['run'], net.fetch, undefined, { env: { ...env(), ...OAUTH_ENV }, retry: { base_ms: 0, cap_ms: 0 }, ...extra });
const tokenCalls = (net: ReturnType<typeof network>, url: string) => net.calls.filter((c) => c.url === url);
const writeCalls = (net: ReturnType<typeof network>, url: string) => net.calls.filter((c) => c.url !== url);

describe('client credentials: one token per grant, renewed once after a 401 (P7.5 D2, P6.6 D5, D6)', () => {
  it('asks the token endpoint with the secret in Basic, then sends the token as Bearer', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, () => new Response('', { status: 201 }));
    assert.equal(await oauthRun(net), 0);
    const [ask] = tokenCalls(net, tokenUrl);
    assert.equal(ask?.method, 'POST');
    assert.equal(ask?.headers.authorization, `Basic ${Buffer.from('cid:csec-456').toString('base64')}`);
    assert.equal(ask?.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(ask?.redirect, 'manual');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(ask?.body ?? '')), { grant_type: 'client_credentials', scope: 'orders:write' });
    assert.equal(writeCalls(net, tokenUrl)[0]?.headers.authorization, 'Bearer tok-1');
  });

  it('one token serves every write until it nears expiry: three batches, one token request', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, () => new Response('', { status: 201 }));
    assert.equal(await oauthRun(net), 0);
    assert.equal(tokenCalls(net, tokenUrl).length, 1);
    assert.equal(writeCalls(net, tokenUrl).length, 3);
  });

  it('a token that expires inside the renewal margin is requested again for each write', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, () => new Response('', { status: 201 }), (n) => json({ access_token: `tok-${n}`, expires_in: 30 }));
    assert.equal(await oauthRun(net), 0);
    // One token for the check that describe makes, then one per write: the margin is never reused.
    assert.equal(tokenCalls(net, tokenUrl).length, 4);
  });

  it('a 401 renews the token once and retries the write once with the new token', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, (c) => new Response('', { status: c.headers.authorization === 'Bearer tok-1' ? 401 : 201 }));
    assert.equal(await oauthRun(net), 0);
    assert.equal(tokenCalls(net, tokenUrl).length, 2);
    // The first write used tok-1 and got a 401; its one retry used tok-2, and so did the batches after it.
    assert.deepEqual(writeCalls(net, tokenUrl).map((c) => c.headers.authorization), ['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-2', 'Bearer tok-2']);
    assert.equal(state().cursor, 5);
  });

  it('a second 401 on the same write is final: one renewal, one retry, then the run fails', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, () => new Response('', { status: 401 }));
    assert.equal(await oauthRun(net), 1);
    assert.equal(tokenCalls(net, tokenUrl).length, 2); // the first token and one renewal
    assert.equal(writeCalls(net, tokenUrl).length, 2); // the write, then its one retry
  });

  it('a transient token endpoint failure is retried; a refusal from it is final, and no write is sent', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    let asked = 0;
    const net = oauthNet(
      tokenUrl,
      () => new Response('', { status: 201 }),
      () => (++asked === 1 ? new Response('', { status: 503, headers: { 'Retry-After': '0' } }) : json({ access_token: 'tok-ok' })),
    );
    assert.equal(await oauthRun(net), 0);
    assert.equal(tokenCalls(net, tokenUrl).length, 2);
    assert.equal(writeCalls(net, tokenUrl)[0]?.headers.authorization, 'Bearer tok-ok');
  });

  it('the token endpoint refusing the client fails the run before any write is sent', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, () => new Response('', { status: 201 }), () => json({ error: 'invalid_client' }, 401));
    assert.equal(await oauthRun(net), 1);
    assert.equal(writeCalls(net, tokenUrl).length, 0);
    assert.match(String(lastFailure()?.error), /invalid_client/);
  });

  it('the client secret and the token never appear in a log line', async () => {
    const tokenUrl = uniqueTokenUrl();
    writeConfig(oauthTarget(tokenUrl));
    const net = oauthNet(tokenUrl, (c) => new Response('', { status: c.headers.authorization === 'Bearer tok-1' ? 401 : 201 }));
    await oauthRun(net);
    const logged = JSON.stringify(events);
    assert.equal(logged.includes('csec-456'), false);
    assert.equal(logged.includes('tok-'), false);
  });
});
