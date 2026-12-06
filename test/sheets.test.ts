import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiSource, type ApiConfig } from '../src/sources/api.ts';
import { sheets } from '../src/adapters/google/sheets.ts';
import { CONNECTORS } from '../src/connectors.ts';
import { OrbitError } from '../src/error.ts';
import type { Job } from '../src/config.ts';
import type { Batch } from '../src/source.ts';

// The real `sheets` registry entry runs through the real API source and client. Only the network is faked.

const TOKEN = 'ya29.secret_token_value';
const env = { SHEETS_TOKEN: TOKEN };
const job = { name: 'customers' } as Job;
const SHEET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const URL_PREFIX = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/`;

const cfgWith = (settings: Record<string, unknown>): ApiConfig =>
  ({ type: 'api', connector: 'sheets', token_env: 'SHEETS_TOKEN', settings }) as ApiConfig;
const baseSettings = {
  spreadsheet_id: SHEET,
  range: 'Customers',
  properties: { Email: 'email', Name: 'name', Plan: 'plan' },
  key: ['email'],
};

type Reply = { status: number; body?: unknown };

function open(settings: Record<string, unknown>, replies: Reply[]) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
    const r = replies.length > 1 ? replies.shift()! : replies[0]!;
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  const source = apiSource(job, cfgWith(settings), env, {
    fetch: fetchFn,
    retry: { base_ms: 1, cap_ms: 5 },
    sleep: async () => {},
    now: () => 0,
    random: () => 0,
  });
  return { source, calls };
}

async function drain(source: ReturnType<typeof open>['source']) {
  const batches: Batch[] = [];
  try {
    for await (const b of source.batches(null)) batches.push(b);
    return { batches, error: undefined as OrbitError | undefined };
  } catch (e) {
    assert.ok(e instanceof OrbitError, `expected an OrbitError, got ${String(e)}`);
    return { batches, error: e };
  }
}

const sheet = (values: unknown[][]) => ({ status: 200, body: { range: 'Customers!A1:C', majorDimension: 'ROWS', values } });
const HEADER = ['Email', 'Name', 'Plan'];

describe('sheets connector', () => {
  it('is registered under its name', () => {
    assert.equal(CONNECTORS.sheets, sheets);
  });

  it('reads the whole range with the bearer token and unformatted values', async () => {
    const { source, calls } = open(baseSettings, [sheet([HEADER, ['a@x.io', 'Ann', 'pro']])]);
    await drain(source);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.startsWith(URL_PREFIX + 'Customers?'));
    assert.match(calls[0]!.url, /valueRenderOption=UNFORMATTED_VALUE/);
    assert.equal(calls[0]!.auth, `Bearer ${TOKEN}`);
  });

  it('maps headers to columns, in any column order, and keys each row', async () => {
    const { source } = open(baseSettings, [sheet([['Plan', 'Email', 'Name'], ['pro', 'a@x.io', 'Ann'], ['free', 'b@x.io']])]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    const rows = batches.flatMap((b) => b.rows);
    assert.deepEqual(rows, [
      { email: 'a@x.io', name: 'Ann', plan: 'pro' },
      { email: 'b@x.io', name: null, plan: 'free' },
    ]);
    assert.deepEqual(batches.flatMap((b) => b.refs), ['row 2', 'row 3']);
  });

  it('refuses rows with a blank key and later rows that repeat a key', async () => {
    const { source } = open(baseSettings, [
      sheet([HEADER, ['', 'NoKey', 'pro'], ['a@x.io', 'Ann', 'pro'], ['a@x.io', 'Dup', 'free']]),
    ]);
    const { batches } = await drain(source);
    assert.deepEqual(batches.flatMap((b) => b.rows), [{ email: 'a@x.io', name: 'Ann', plan: 'pro' }]);
    const rejected = batches.flatMap((b) => b.rejected ?? []);
    assert.deepEqual(rejected.map((r) => r.reason), ['missing_key', 'duplicate_key']);
  });

  it('yields nothing for an empty range', async () => {
    const { source } = open(baseSettings, [{ status: 200, body: { range: 'Customers' } }]);
    const { batches, error } = await drain(source);
    assert.equal(error, undefined);
    assert.deepEqual(batches, []);
  });

  it('fails as config when a mapped header is missing from the first row', async () => {
    const { source } = open(baseSettings, [sheet([['Email', 'Name']])]);
    const { error } = await drain(source);
    assert.equal(error?.where, 'config');
    assert.match(String(error?.message), /header 'Plan' is not in the first row/);
  });

  it('reports a refused spreadsheet as forbidden', async () => {
    const { source } = open(baseSettings, [{ status: 403, body: { error: { message: 'denied' } } }]);
    const { error } = await drain(source);
    assert.match(String(error?.message), /403/);
  });

  it('rejects a key column that is not mapped', () => {
    assert.throws(
      () => open({ ...baseSettings, key: ['id'] }, [sheet([HEADER])]),
      (e: unknown) => e instanceof OrbitError && e.where === 'config',
    );
  });

  it('rejects two headers that map to one column', () => {
    assert.throws(
      () => open({ ...baseSettings, properties: { Email: 'email', Mail: 'email' } }, [sheet([HEADER])]),
      (e: unknown) => e instanceof OrbitError && e.where === 'config',
    );
  });
});
