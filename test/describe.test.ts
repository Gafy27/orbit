import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Job } from '../src/config.ts';
import { openCosmos } from '../src/adapters/cosmos/index.ts';

// The shape a running Cosmos returns for rift/workspaces: `operations`, no `write_mode`.
const operationsOnly = {
  name: 'workspaces',
  kind: 'operational',
  schema_revision: 1,
  key: ['id'],
  columns: [{ name: 'id', type: 'text', nullable: false, key: true }, { name: 'slug', type: 'text', nullable: false, key: false }],
  operations: { read: { allowed: true }, upsert: { allowed: true, on_conflict_required: false } },
  limits: { max_rows: 1000, max_body_rows: 1000 },
};

const target = { base_url: 'http://127.0.0.1:9', org: 'rift', table: 'workspaces', max_body_bytes: 1_000_000 } as Extract<Job['target'], { type: 'cosmos' }>;
const describeWith = (body: unknown) => {
  const fakeFetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
  return openCosmos(target, {}, { fetch: fakeFetch, retry: { base_ms: 1, cap_ms: 5 } }).describe();
};

describe('cosmos describe (P7.2 D1)', () => {
  it('an allowed upsert operation offers append_dedup, and keeps the key', async () => {
    const d = await describeWith(operationsOnly);
    assert.deepEqual(d.declaration.sync_modes, ['append_dedup']);
    assert.deepEqual(d.key, ['id']);
  });

  it('an explicit append_only operational table offers no sync mode (P7.2 D7)', async () => {
    const d = await describeWith({ ...operationsOnly, write_mode: 'append_only' });
    assert.deepEqual(d.declaration.sync_modes, []);
  });

  it('a keyed lake table offers append_dedup: a repeated row answers key_exists, an idempotent write (P7.2 D3, D7)', async () => {
    const d = await describeWith({ ...operationsOnly, kind: 'lake', write_mode: 'append_only' });
    assert.deepEqual(d.declaration.sync_modes, ['append_dedup']);
  });

  it('a keyless lake table offers no sync mode: its repeated row may duplicate (P7.2 D7)', async () => {
    const d = await describeWith({ ...operationsOnly, kind: 'lake', write_mode: 'append_only', key: [] });
    assert.deepEqual(d.declaration.sync_modes, []);
  });

  it('describes a table that says nothing about writes without failing: it offers no sync mode', async () => {
    const { operations: _, ...neither } = operationsOnly;
    const d = await describeWith(neither);
    assert.deepEqual(d.declaration.sync_modes, []);
  });

  it('accepts records only, with the describe row cap and the job byte cap (P7.2 D3)', async () => {
    const d = await describeWith(operationsOnly);
    assert.deepEqual(d.declaration, { accepts: ['records'], sync_modes: ['append_dedup'] });
    assert.deepEqual(d.max_batch, { rows: 1000, bytes: 1_000_000 });
  });

  it('a /describe with no row cap advertises the Cosmos default of 1000 (P1.2 D3)', async () => {
    const { limits: _, ...noLimits } = operationsOnly;
    assert.equal((await describeWith(noLimits)).max_batch.rows, 1000);
  });

  it('a collection may name its own table, and that table is the one described (P7.2 D4)', async () => {
    const asked: string[] = [];
    const fakeFetch = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(operationsOnly), { status: 200 });
    }) as typeof fetch;
    await openCosmos(target, {}, { fetch: fakeFetch, collection_target: 'other_table' }).describe();
    assert.match(asked[0] ?? '', /\/tables\/other_table\/describe$/);
  });
});
