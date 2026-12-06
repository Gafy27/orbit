import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openCosmos } from '../src/adapters/cosmos/index.ts';
import { rowMapper } from '../src/mapping.ts';
import type { Row } from '../src/source.ts';

// P2.3. The mapper is pure: these tests need no network and no database.

const col = (name: string, type = 'text') => ({ name, type });
const table = {
  key: ['id'],
  columns: [col('id', 'bigint'), col('qty', 'integer'), col('price', 'numeric(20,4)'), col('active', 'boolean'), col('note')],
};
const csv = (rename?: Record<string, string>) => rowMapper(table, { rename, typed: true });
const plain = (rename?: Record<string, string>) => rowMapper(table, { rename, typed: false });

describe('mapper: names (P2.3 D1)', () => {
  it('renames through mapping and drops fields that are not table columns, reporting them once per run', () => {
    const m = rowMapper(table, { rename: { customer_id: 'id' }, typed: false });
    const out = m.map([{ customer_id: 1, note: 'a', internal: 'x' }, { customer_id: 2, debug: 1 }]);
    assert.deepEqual(out.rows, [{ id: 1, note: 'a' }, { id: 2 }]);
    assert.deepEqual(m.dropped().sort(), ['debug', 'internal']);
  });

  it('column names are case-sensitive', () => {
    const out = plain().map([{ ID: 1, id: 2 }]);
    assert.deepEqual(out.rows, [{ id: 2 }]);
  });

  it('a mapping that renames to a non-column drops the source field', () => {
    const m = rowMapper(table, { rename: { legacy: 'nope' }, typed: false });
    assert.deepEqual(m.map([{ id: 1, legacy: 'x' }]).rows, [{ id: 1 }]);
    assert.deepEqual(m.dropped(), ['legacy']);
  });
});

describe('mapper: uniform keys, no padding (P2.3 D3)', () => {
  it('a sparse row keeps only its own fields: absent is never turned into null', () => {
    const out = plain().map([{ id: 1, qty: 5 }, { id: 2 }]);
    assert.deepEqual(out.rows, [{ id: 1, qty: 5 }, { id: 2 }]);
    assert.equal('qty' in out.rows[1]!, false);
  });

  it('a CSV row with fewer cells keeps its missing fields absent too', () => {
    const out = csv().map([{ id: '1', qty: '' }, { id: '2' }]);
    assert.deepEqual(out.rows, [{ id: 1, qty: null }, { id: 2 }]);
  });
});

describe('mapper: key check (P2.3 D4)', () => {
  it('a row with a missing or null key is rejected as missing_key, and the rest of the batch is kept', () => {
    const out = plain().map([{ id: 1 }, { note: 'no key' }, { id: null, note: 'null key' }, { id: 4 }]);
    assert.deepEqual(out.rows, [{ id: 1 }, { id: 4 }]);
    assert.deepEqual(out.rejected, [
      { batch_index: 1, reason: 'missing_key', field: 'id' },
      { batch_index: 2, reason: 'missing_key', field: 'id' },
    ]);
  });

  it('an empty CSV key cell counts as a missing key', () => {
    const out = csv().map([{ id: '' }, { id: '7' }]);
    assert.deepEqual(out.rows, [{ id: 7 }]);
    assert.equal(out.rejected[0]?.reason, 'missing_key');
  });

  it('a composite key checks every column', () => {
    const m = rowMapper({ key: ['a', 'b'], columns: [col('a'), col('b')] }, { typed: false });
    const out = m.map([{ a: 1, b: 2 }, { a: 1 }]);
    assert.deepEqual(out.rows, [{ a: 1, b: 2 }]);
    assert.equal(out.rejected[0]?.field, 'b');
  });
});

describe('mapper: CSV values are typed from /describe (P2.3 D2)', () => {
  it('integers and floats become numbers, booleans become true or false, text stays text', () => {
    const out = csv().map([{ id: '12', qty: '-3', price: '19.9900', active: 'true', note: 'hi' }]);
    assert.deepEqual(out.rows, [{ id: 12, qty: -3, price: 19.99, active: true, note: 'hi' }]);
  });

  it('an empty cell is null for every type', () => {
    const out = csv().map([{ id: '1', qty: '', price: '', active: '', note: '' }]);
    assert.deepEqual(out.rows, [{ id: 1, qty: null, price: null, active: null, note: null }]);
  });

  it('a bad value rejects the row with the column name, not the value, and keeps the others', () => {
    const out = csv().map([{ id: '1', qty: 'abc' }, { id: '2', qty: '3' }, { id: '3', qty: '1.5' }]);
    assert.deepEqual(out.rows, [{ id: 2, qty: 3 }]);
    assert.deepEqual(out.rejected, [
      { batch_index: 0, reason: 'bad_value', field: 'qty' },
      { batch_index: 2, reason: 'bad_value', field: 'qty' },
    ]);
    assert.equal(JSON.stringify(out.rejected).includes('abc'), false);
  });

  it('booleans are strict: only true and false', () => {
    const out = csv().map([{ id: '1', active: 'True' }, { id: '2', active: '0' }]);
    assert.equal(out.rejected.length, 2);
    assert.ok(out.rejected.every((r) => r.field === 'active'));
  });

  it('a number column accepts exponents and a leading sign, rejects words', () => {
    const out = csv().map([{ id: '1', price: '1e3' }, { id: '2', price: '+.5' }, { id: '3', price: 'NaN' }]);
    assert.deepEqual(out.rows, [{ id: 1, price: 1000 }, { id: 2, price: 0.5 }]);
    assert.equal(out.rejected[0]?.field, 'price');
  });

  it('a column type the mapper does not know is text', () => {
    const m = rowMapper({ key: ['id'], columns: [col('id', 'bigint'), col('geo', 'geometry')] }, { typed: true });
    assert.deepEqual(m.map([{ id: '1', geo: '1,2' }]).rows, [{ id: 1, geo: '1,2' }]);
  });
});

describe('mapper: untyped sources pass values through (P2.3 D2)', () => {
  it('Postgres and JSONL values are sent as parsed, never coerced', () => {
    const when = new Date('2026-01-02T03:04:05.123Z');
    const out = plain().map([{ id: '1', qty: '5', price: '19.9900', active: 1, note: when }]);
    assert.deepEqual(out.rows, [{ id: '1', qty: '5', price: '19.9900', active: 1, note: when }]);
  });
});

describe('describe: the key must be a column (P2.3 D4 depends on it)', () => {
  const describeWith = (body: Row) =>
    openCosmos(
      { type: 'cosmos', base_url: 'http://127.0.0.1:1', org: 'a', table: 't', max_body_bytes: 1_000_000 },
      {},
      { fetch: async () => new Response(JSON.stringify(body), { status: 200 }), retry: { tries: 1 } },
    ).describe();

  it('a describe without columns is refused, so no field is silently dropped', async () => {
    await assert.rejects(describeWith({ kind: 'operational', write_mode: 'upsert', key: ['id'], schema_revision: 1 }), /columns/);
  });

  it('a key that is not a column is refused', async () => {
    await assert.rejects(
      describeWith({ kind: 'operational', write_mode: 'upsert', key: ['sku'], columns: [col('id')], schema_revision: 1 }),
      /every key column/,
    );
  });
});
