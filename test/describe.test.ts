import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Job } from '../src/config.ts';
import { cosmosClient } from '../src/cosmos.ts';
import { OrbitError } from '../src/error.ts';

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

const target = { base_url: 'http://127.0.0.1:9', org: 'rift', table: 'workspaces', max_body_bytes: 1_000_000 } as Job['target'];
const describeWith = (body: unknown) => {
  const fakeFetch = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
  return cosmosClient(target, {}, { fetch: fakeFetch, retry: { base_ms: 1, cap_ms: 5 } }).describe();
};

describe('cosmos describe', () => {
  it('reads an allowed upsert operation as write_mode upsert', async () => {
    const d = await describeWith(operationsOnly);
    assert.equal(d.write_mode, 'upsert');
    assert.deepEqual(d.key, ['id']);
  });

  it('keeps an explicit write_mode', async () => {
    assert.equal((await describeWith({ ...operationsOnly, write_mode: 'append_only' })).write_mode, 'append_only');
  });

  it('refuses a table that says neither', async () => {
    const { operations: _, ...neither } = operationsOnly;
    await assert.rejects(describeWith(neither), (e: unknown) => e instanceof OrbitError && e.where === 'cosmos');
  });
});
