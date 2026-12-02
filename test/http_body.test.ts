import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { httpSettings, openHttp, type HttpSettings } from '../src/destinations/http.ts';
import type { Table } from '../src/destination.ts';
import type { Item } from '../src/source.ts';

// P7.6: what a record becomes on the wire (D1, D2), the caps measured on that body (D3), and the replay identity (D4).
// Every request goes to a fake fetch, never the network.

const URL_ = 'https://api.example.test/v1/orders';
const table: Table = { key: [], declaration: { accepts: ['records'], sync_modes: ['append'] }, max_batch: { rows: 1000, bytes: 1_000_000 } };

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>; // names lower-cased, as Headers reads them
  body: string;
}

// `statuses` answers the calls in order; after them every call is 201.
function sink(statuses: number[] = []) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return new Response('', { status: statuses[calls.length - 1] ?? 201 });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const item = (id: number, extra: Record<string, unknown> = {}): Item => ({ row: { id, name: `n${id}`, ...extra }, source_ref: `row:${id}` });

// Opens a destination from raw settings, as a job does. The job name is what an idempotency key is derived from.
function open(over: Record<string, unknown> = {}, job = 'orders', statuses: number[] = [], retry: Record<string, unknown> = { tries: 1 }) {
  const net = sink(statuses);
  const settings: HttpSettings = httpSettings.parse({ type: 'http', url: URL_, ...over });
  const dest = openHttp(settings, {}, { fetch: net.fetch, job, retry });
  const send = (items: Item[]) => dest.send(table, items, { sync_mode: 'append', cursor_after: null });
  return { dest, send, calls: net.calls };
}

const bodyOf = (call: Call | undefined): unknown => JSON.parse(call?.body ?? 'null');

describe('field mapping is a table, not a template (P7.6 D2)', () => {
  it('renames a source field, adds a constant, and sends only the mapped object', async () => {
    const d = open({ fields: [{ to: 'order_id', from: 'id' }, { to: 'kind', constant: 'order' }] });
    await d.send([item(1)]);
    assert.deepEqual(bodyOf(d.calls[0]), [{ order_id: 1, kind: 'order' }]);
  });

  it('a record is sent as it was read when no fields are configured (P7.4 D5)', async () => {
    const d = open();
    await d.send([item(1)]);
    assert.deepEqual(bodyOf(d.calls[0]), [{ id: 1, name: 'n1' }]);
  });

  it('omit_if_empty drops a missing or empty name; without the flag a missing value is sent as null', async () => {
    const d = open({
      body: 'ndjson',
      fields: [{ to: 'a', from: 'x', omit_if_empty: true }, { to: 'b', from: 'y' }],
    });
    await d.send([
      { row: { id: 1 }, source_ref: 'row:1' },
      { row: { x: '', y: 'v' }, source_ref: 'row:2' },
    ]);
    assert.deepEqual(d.calls[0]?.body.trim().split('\n').map((l) => JSON.parse(l)), [{ b: null }, { b: 'v' }]);
  });

  it('a value that is not a string, number or boolean rejects its record as unmappable, and the rest are sent', async () => {
    const d = open({ fields: [{ to: 't', from: 'tags' }] });
    const sent = await d.send([
      { row: { tags: ['a'] }, source_ref: 'row:1' },
      { row: { tags: 'x' }, source_ref: 'row:2' },
    ]);
    assert.deepEqual(sent.rejected, [{ source_ref: 'row:1', reason: 'unmappable', hint: 'tags is not a string, number or boolean' }]);
    assert.equal(sent.sent, 1);
    assert.deepEqual(bodyOf(d.calls[0]), [{ t: 'x' }]);
  });

  it('a field has a source field or a constant, not both and not neither', () => {
    const ok = (fields: unknown[]) => httpSettings.safeParse({ type: 'http', url: URL_, fields }).success;
    assert.equal(ok([{ to: 'a' }]), false);
    assert.equal(ok([{ to: 'a', from: 'x', constant: 1 }]), false);
    assert.equal(ok([{ to: 'a', from: 'x' }, { to: 'b', constant: true }]), true);
  });

  it('a destination name appears once, and a placeholder must name one', () => {
    const ok = (over: Record<string, unknown>) => httpSettings.safeParse({ type: 'http', url: URL_, ...over }).success;
    assert.equal(ok({ fields: [{ to: 'a', from: 'x' }, { to: 'a', from: 'y' }] }), false);
    assert.equal(ok({ body: 'per_record', url: `${URL_}/{id}`, fields: [{ to: 'key', from: 'id' }] }), false);
    assert.equal(ok({ body: 'per_record', url: `${URL_}/{key}`, fields: [{ to: 'key', from: 'id' }] }), true);
  });

  it('a placeholder fills from the mapped name, so a rename is visible to the URL (P7.5 D1)', async () => {
    const d = open({ body: 'per_record', url: `${URL_}/{key}`, fields: [{ to: 'key', from: 'id' }] });
    await d.send([item(7)]);
    assert.equal(d.calls[0]?.url, `${URL_}/7`);
    assert.deepEqual(bodyOf(d.calls[0]), { key: 7 });
  });
});

describe('the body modes and the Content-Type (P7.6 D1)', () => {
  it('ndjson writes one mapped object per line, with the ndjson content type', async () => {
    const d = open({ body: 'ndjson' });
    await d.send([item(1), item(2)]);
    assert.equal(d.calls[0]?.headers['content-type'], 'application/x-ndjson');
    assert.equal(d.calls[0]?.body, '{"id":1,"name":"n1"}\n{"id":2,"name":"n2"}\n');
  });

  it('a static Content-Type replaces the default, whatever the case of its name, and is sent once', async () => {
    const d = open({ headers: { 'content-type': 'application/vnd.orders+json' } });
    await d.send([item(1)]);
    assert.equal(d.calls[0]?.headers['content-type'], 'application/vnd.orders+json');
  });
});

describe('size caps are measured on the body that is sent (P7.6 D3)', () => {
  it('a field the mapping drops does not count toward max_bytes', async () => {
    const d = open({ max_bytes: 60, fields: [{ to: 'id', from: 'id' }] });
    const sent = await d.send([item(1, { blob: 'x'.repeat(100) })]);
    assert.deepEqual(sent.rejected, []);
    assert.equal(sent.sent, 1);
  });

  it('without the mapping, the same record is over the cap and is rejected as row_too_large', async () => {
    const d = open({ max_bytes: 60 });
    const sent = await d.send([item(1, { blob: 'x'.repeat(100) })]);
    assert.deepEqual(sent.rejected, [{ source_ref: 'row:1', reason: 'row_too_large' }]);
  });
});

describe('the idempotency header is derived from the job and the records (P7.6 D4)', () => {
  const key = (c: Call | undefined) => c?.headers['idempotency-key'];

  it('sends one Idempotency-Key per request, and the same key when the same records are sent again', async () => {
    const first = open();
    const again = open();
    await first.send([item(1), item(2)]);
    await again.send([item(1), item(2)]);
    assert.ok(key(first.calls[0]));
    assert.equal(key(first.calls[0]), key(again.calls[0]));
  });

  it('a retry after a transient failure sends the same key and the same body', async () => {
    const d = open({}, 'orders', [503], { tries: 3, base_ms: 0, cap_ms: 0 });
    await d.send([item(1)]);
    assert.equal(d.calls.length, 2);
    assert.equal(key(d.calls[0]), key(d.calls[1]));
    assert.equal(d.calls[0]?.body, d.calls[1]?.body);
  });

  it('the key changes with the records, their order, and the job', async () => {
    const a = open({}, 'orders');
    await a.send([item(1), item(2)]);
    await a.send([item(2), item(1)]);
    await a.send([item(1)]);
    const other = open({}, 'invoices');
    await other.send([item(1), item(2)]);
    const [ab, ba, one] = [key(a.calls[0]), key(a.calls[1]), key(a.calls[2])];
    assert.notEqual(ab, ba);
    assert.notEqual(ab, one);
    assert.notEqual(key(a.calls[0]), key(other.calls[0]));
  });

  it('per_record sends one key per record, stable across a replay', async () => {
    const d = open({ body: 'per_record' });
    await d.send([item(1), item(2)]);
    const replay = open({ body: 'per_record' });
    await replay.send([item(1)]);
    assert.notEqual(key(d.calls[0]), key(d.calls[1]));
    assert.equal(key(d.calls[0]), key(replay.calls[0]));
  });

  it('the header name is the operator\'s choice; the value is printable ASCII', async () => {
    const d = open({ idempotency: { header: 'X-Request-Id' } });
    await d.send([item(1)]);
    assert.equal(d.calls[0]?.headers['idempotency-key'], undefined);
    assert.match(d.calls[0]?.headers['x-request-id'] ?? '', /^[\x20-\x7e]+$/);
  });

  it('idempotency false sends no header, and the destination offers append only', async () => {
    const d = open({ idempotency: false });
    await d.send([item(1)]);
    assert.equal(Object.keys(d.calls[0]?.headers ?? {}).some((h) => h.includes('idempotency')), false);
    assert.deepEqual((await d.dest.describe()).declaration.sync_modes, ['append']);
  });

  it('with the header on, the destination offers append_dedup as well (P7.2 D7)', async () => {
    assert.deepEqual((await open().dest.describe()).declaration.sync_modes, ['append', 'append_dedup']);
  });

  it('the idempotency header cannot be a static header, nor Authorization', () => {
    const ok = (over: Record<string, unknown>) => httpSettings.safeParse({ type: 'http', url: URL_, ...over }).success;
    assert.equal(ok({ headers: { 'idempotency-key': 'x' } }), false);
    assert.equal(ok({ idempotency: { header: 'Authorization' } }), false);
    assert.equal(ok({ idempotency: { header: 'X-Request-Id' }, headers: { 'X-Api-Version': '2' } }), true);
  });
});
