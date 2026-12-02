import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { sourceCollection, type DestinationDeclaration } from '../src/contract.ts';
import type { Destination, Table } from '../src/destination.ts';
import { OrbitError } from '../src/error.ts';
import type { Json, Payload, Row, Source } from '../src/source.ts';

// P7.1 D3: a job names its destination type. A missing or unknown type is a config error, exit 2, before any connection.
// P7.1 D1: the loop knows only the Destination seam. A destination that is not Cosmos runs the same loop.

let dir: string;
let events: Record<string, unknown>[];
let fetches: number;
const env = () => ({ ORBIT_CONFIG: join(dir, 'orbit.config.yaml'), ORBIT_STATE_DIR: join(dir, 'state'), SOURCE_DATABASE_URL: 'postgres://x' });
const log = (e: Record<string, unknown>) => void events.push(e);
const lastFailure = () => events.findLast((e) => e.event === 'failed');
const countingFetch = (async () => {
  fetches++;
  return new Response('{}', { status: 500 });
}) as typeof fetch;

// `collections` is the job's configured catalog, written as the YAML the job file would hold.
const writeConfig = (target: string, collections = '') =>
  writeFileSync(
    join(dir, 'orbit.config.yaml'),
    `jobs:\n  - name: orders\n    source: { type: postgres, table: public.orders, key: [id] }\n    target: ${target}\n    batch_size: 2\n${collections}`,
  );
const cosmosTarget = '{ type: cosmos, base_url: "http://127.0.0.1:9", org: acme, table: orders }';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-dest-'));
  events = [];
  fetches = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('target.type is required (P7.1 D3)', () => {
  it('a target with no type is a config error, exit 2, and names the field', async () => {
    writeConfig('{ base_url: "http://127.0.0.1:9", org: acme, table: orders }');
    assert.equal(await main(['run'], { env: env(), log, fetch: countingFetch }), 2);
    assert.equal(lastFailure()?.where, 'config');
    assert.match(String(lastFailure()?.error), /target\.type is required/);
    assert.equal(fetches, 0);
  });

  it('a type no connector is registered for is a config error, exit 2, and lists the known types', async () => {
    writeConfig('{ type: mysql, base_url: "http://127.0.0.1:9", org: acme, table: orders }');
    assert.equal(await main(['run'], { env: env(), log, fetch: countingFetch }), 2);
    assert.match(String(lastFailure()?.error), /unknown target type 'mysql' \(one of: cosmos, rift, http\)/);
    assert.equal(fetches, 0);
  });

  it('check fails the same way, before any connection', async () => {
    writeConfig('{ org: acme, table: orders, base_url: "http://127.0.0.1:9" }');
    assert.equal(await main(['check'], { env: env(), log, fetch: countingFetch }), 2);
    assert.equal(fetches, 0);
  });
});

// ---- the loop, through a destination that is not Cosmos --------------------

// What the in-memory sink declares by default: records, and append_dedup (P7.2 D3).
const memoryDeclaration: DestinationDeclaration = { accepts: ['records'], sync_modes: ['append_dedup'] };
const memoryLimits = { rows: 1000, bytes: 1_000_000 };

// The source's one collection: the orders table, keyed by id (P7.2 D1). `offer` overrides any of its facts.
const offering = (offer: Record<string, unknown> = {}) => [
  sourceCollection.parse({ name: 'orders', default_primary_key: ['id'], ...offer }),
];

// Five rows in batches of two, the cursor being how many rows were delivered.
const rowsSource = (total = 5, offer: Record<string, unknown> = {}): Source => ({
  catalog: () => offering(offer),
  async *batches(after: Json | null) {
    for (let at = typeof after === 'number' ? after : 0; at < total; at += 2) {
      const end = Math.min(at + 2, total);
      const rows: Row[] = Array.from({ length: end - at }, (_, i) => ({ id: at + i, name: `n${at + i}` }));
      yield { rows, refs: rows.map((r) => `row:${r.id}`), cursorAfter: end };
    }
  },
});

// An in-memory destination. It keeps what it was sent, and refuses from batch `failFrom` on.
function memoryDestination(failFrom = Infinity, declaration: Partial<DestinationDeclaration> = {}) {
  const kept: Payload[][] = [];
  const table: Table = {
    key: ['id'],
    columns: [{ name: 'id', type: 'integer' }, { name: 'name', type: 'text' }],
    declaration: { ...memoryDeclaration, ...declaration },
    max_batch: memoryLimits,
  };
  const dest: Destination = {
    note: 'in memory',
    async describe() {
      return table;
    },
    summary: () => ({ kind: 'memory' }),
    plan: (_t, items) => ({ requests: [items], rejected: [] }),
    async send(_t, items) {
      if (kept.length >= failFrom) throw new OrbitError('destination', 'refused on purpose');
      kept.push(items);
      return { sent: items.length, key_exists: 0, rejected: [] };
    },
  };
  return { dest, kept };
}

describe('the loop talks only to the destination seam (P7.1 D1)', () => {
  it('runs a job end to end through a destination the core does not know, and checkpoints every batch', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination();
    const code = await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest });
    assert.equal(code, 0);
    assert.equal(kept.flat().length, 5);
    assert.equal(events.findLast((e) => e.event === 'summary')?.rows_sent, 5);
    assert.equal(JSON.parse(readFileSync(join(dir, 'state', 'orders.json'), 'utf8')).cursor, 5);
  });

  it('a refused batch leaves the checkpoint at the last acknowledged batch', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination(1); // batch one is kept; batch two is refused
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 1);
    assert.equal(kept.length, 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'state', 'orders.json'), 'utf8')).cursor, 2);
    assert.equal(lastFailure()?.where, 'destination');
  });

  it('a dry run asks the destination for its plan and sends nothing', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination();
    assert.equal(await main(['run', '--dry-run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 0);
    assert.equal(kept.length, 0);
    const preview = events.find((e) => e.event === 'dry_run');
    assert.equal(preview?.note, 'in memory');
    assert.deepEqual((preview?.requests as { rows: number }[]).map((r) => r.rows), [2]);
  });
});

// ---- the core resolves the job's catalog against both sides (P7.2 D1, D4, D5) ----

describe('the job catalog is checked against the source and the destination (P7.2 D1, D4, D5)', () => {
  it('a records source into a destination that offers append_dedup runs, with the mode resolved from the destination', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination();
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 0);
    assert.equal(kept.flat().length, 5);
  });

  it('a files collection into a destination that accepts only records is a configuration error, exit 2, and nothing is sent', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination();
    const files = rowsSource(5, { nature: 'files' });
    assert.equal(await main(['run'], { env: env(), log, openSource: () => files, openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.equal(lastFailure()?.where, 'config');
    assert.match(String(lastFailure()?.error), /'orders' is files; the destination accepts records/);
  });

  it('check reports a destination that accepts only files and refuses the records collection, exit 2, and says what it accepts', async () => {
    writeConfig(cosmosTarget);
    const { dest } = memoryDestination(Infinity, { accepts: ['files'] });
    assert.equal(await main(['check'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    const check = events.find((e) => e.event === 'check');
    assert.equal(check?.supported, false);
    assert.deepEqual(check?.declaration, { accepts: ['files'], sync_modes: ['append_dedup'] });
    assert.match(String(check?.reason), /'orders' is records; the destination accepts files/);
  });

  it('a destination that offers no sync mode refuses the job at run start, exit 2, and sends nothing', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination(Infinity, { sync_modes: [] });
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.match(String(lastFailure()?.error), /'orders': the destination offers no sync mode for this target/);
  });

  it('a job asking for a sync mode the destination does not offer is refused, exit 2, before any row is sent', async () => {
    writeConfig(cosmosTarget, '    collections:\n      - { name: orders, destination_sync_mode: append }\n');
    const { dest, kept } = memoryDestination();
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.match(String(lastFailure()?.error), /'orders' asks for append; the destination offers append_dedup/);
  });

  it('a job naming a collection the source does not offer is refused, exit 2, and says what the source offers', async () => {
    writeConfig(cosmosTarget, '    collections:\n      - { name: invoices }\n');
    const { dest, kept } = memoryDestination();
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.match(String(lastFailure()?.error), /'invoices' is not in the source's catalog \(offers: orders\)/);
  });

  it('a job asking for incremental from a source that offers only full refresh is refused, exit 2', async () => {
    writeConfig(cosmosTarget, '    collections:\n      - { name: orders, source_sync_mode: incremental }\n');
    const { dest } = memoryDestination();
    assert.equal(await main(['check'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    assert.match(String(events.find((e) => e.event === 'check')?.reason), /'orders' asks for incremental; the source supports full_refresh/);
  });

  it('a job that lists two collections is refused for now: a run takes one collection', async () => {
    writeConfig(cosmosTarget, '    collections:\n      - { name: orders }\n      - { name: orders }\n');
    const { dest, kept } = memoryDestination();
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.match(String(lastFailure()?.error), /a run takes one collection for now/);
  });

  it('a source that offers no primary key cannot run into an append_dedup destination without one, exit 2', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination();
    const keyless = rowsSource(5, { default_primary_key: undefined });
    assert.equal(await main(['run'], { env: env(), log, openSource: () => keyless, openDestination: () => dest }), 2);
    assert.equal(kept.length, 0);
    assert.match(String(lastFailure()?.error), /'orders' is append_dedup and needs a primary key/);
  });

  it('a destination that offers overwrite only runs in overwrite, the mode it offers (P7.2 D3)', async () => {
    writeConfig(cosmosTarget);
    const { dest, kept } = memoryDestination(Infinity, { sync_modes: ['overwrite'] });
    assert.equal(await main(['run'], { env: env(), log, openSource: () => rowsSource(), openDestination: () => dest }), 0);
    assert.equal(kept.flat().length, 5);
  });
});

describe('orbit discover (P7.2 D1)', () => {
  it('prints the collections the source offers, and writes nothing and opens no destination', async () => {
    writeConfig(cosmosTarget);
    let opened = false;
    const code = await main(['discover'], {
      env: env(),
      log,
      openSource: () => rowsSource(5, { sync_modes: ['incremental'], default_cursor_field: 'id' }),
      openDestination: () => {
        opened = true;
        return memoryDestination().dest;
      },
    });
    assert.equal(code, 0);
    assert.equal(opened, false);
    assert.deepEqual(events.find((e) => e.event === 'catalog')?.collections, [
      { name: 'orders', nature: 'records', sync_modes: ['incremental'], source_defined_cursor: false, default_cursor_field: 'id', default_primary_key: ['id'] },
    ]);
  });

  it('is a usage line with the other per-job commands', async () => {
    assert.equal(await main(['discover', '--dry-run'], { env: env(), log }), 2);
  });
});
