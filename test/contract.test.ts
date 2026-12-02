import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  configuredCollection,
  destinationDeclaration,
  resolveCatalog,
  sourceCollection,
  type DestinationDeclaration,
  type SourceCollection,
} from '../src/contract.ts';

// P7.2 D1-D5. The vocabulary is closed zod enums, the catalog is parsed, and one resolution applies the defaults and
// the rules to a job's configured catalog against the source's catalog and the destination's declaration.

const offer = (over: Record<string, unknown> = {}): SourceCollection => sourceCollection.parse({ name: 'orders', ...over });
const append = (over: Partial<DestinationDeclaration> = {}): DestinationDeclaration => ({
  accepts: ['records'],
  sync_modes: ['append', 'append_dedup', 'overwrite'],
  ...over,
});
const dedup: DestinationDeclaration = { accepts: ['records'], sync_modes: ['append_dedup'] };

describe('a source collection is parsed and closed (P7.2 D1, D2)', () => {
  it('an empty sync list means full_refresh, as in Airbyte', () => {
    assert.deepEqual(offer().sync_modes, ['full_refresh']);
  });

  it('defaults to records, with no cursor and no primary key', () => {
    assert.deepEqual(offer(), {
      name: 'orders',
      nature: 'records',
      sync_modes: ['full_refresh'],
      source_defined_cursor: false,
    });
  });

  it('refuses a sync mode outside the closed list, an unknown field and an empty name', () => {
    assert.equal(sourceCollection.safeParse({ name: 'x', sync_modes: ['cdc'] }).success, false);
    assert.equal(sourceCollection.safeParse({ name: 'x', schema: {} }).success, false);
    assert.equal(sourceCollection.safeParse({ name: '' }).success, false);
  });

  it('refuses a collection that mixes records and files, which is not a value of nature', () => {
    assert.equal(sourceCollection.safeParse({ name: 'x', nature: 'both' }).success, false);
  });
});

describe('a destination declares what it accepts and the sync modes it offers (P7.2 D3)', () => {
  it('accepts a declaration with records and an offered mode, and refuses a mode outside the list', () => {
    assert.equal(destinationDeclaration.safeParse(dedup).success, true);
    assert.equal(destinationDeclaration.safeParse({ accepts: ['records'], sync_modes: ['upsert'] }).success, false);
    assert.equal(destinationDeclaration.safeParse({ accepts: [], sync_modes: [] }).success, false);
  });

  it('a destination may offer no sync mode at all: nothing can run into it', () => {
    assert.equal(destinationDeclaration.safeParse({ accepts: ['records'], sync_modes: [] }).success, true);
  });
});

describe('a configured collection in the job file (P7.2 D4)', () => {
  it('needs only a name; every mode and key is optional and resolved', () => {
    assert.deepEqual(configuredCollection.parse({ name: 'orders' }), { name: 'orders' });
  });

  it('refuses an unknown key, so a misspelt mode is an error and not ignored', () => {
    assert.equal(configuredCollection.safeParse({ name: 'orders', sync_mode: 'incremental' }).success, false);
  });
});

describe('resolveCatalog: the defaults (P7.2 D4)', () => {
  it('with no configured collections, runs the source first collection with every mode resolved', () => {
    const r = resolveCatalog(undefined, [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.collections, [
      { name: 'orders', source_sync_mode: 'full_refresh', destination_sync_mode: 'append_dedup', source_defined_cursor: false, primary_key: ['id'] },
    ]);
  });

  it('picks incremental when the source offers it and a cursor resolves, else the source first mode', () => {
    const withCursor = resolveCatalog(undefined, [offer({ sync_modes: ['full_refresh', 'incremental'], default_cursor_field: 'updated_at', default_primary_key: ['id'] })], dedup);
    assert.equal(withCursor.collections[0]?.source_sync_mode, 'incremental');
    assert.equal(withCursor.collections[0]?.cursor, 'updated_at');

    const noCursor = resolveCatalog(undefined, [offer({ sync_modes: ['full_refresh', 'incremental'], default_primary_key: ['id'] })], dedup);
    assert.equal(noCursor.collections[0]?.source_sync_mode, 'full_refresh');
  });

  it('picks the first destination mode the destination offers, in the enum order', () => {
    const r = resolveCatalog(undefined, [offer()], { accepts: ['records'], sync_modes: ['overwrite', 'append'] });
    assert.equal(r.collections[0]?.destination_sync_mode, 'append');
  });

  it('a source with no collections is a problem, not a crash', () => {
    assert.deepEqual(resolveCatalog(undefined, [], dedup).problems, ['the source offers no collections']);
  });
});

describe('resolveCatalog: the rules a configured catalog must meet (P7.2 D1, D4, D5)', () => {
  it('a collection the source does not offer names what it does offer', () => {
    const r = resolveCatalog([{ name: 'invoices' }], [offer()], dedup);
    assert.deepEqual(r.problems, ["'invoices' is not in the source's catalog (offers: orders)"]);
  });

  it('a collection listed twice is a problem', () => {
    const r = resolveCatalog([{ name: 'orders' }, { name: 'orders' }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.problems, ["'orders' is listed twice"]);
  });

  it('the nature must be one the destination accepts', () => {
    const r = resolveCatalog(undefined, [offer({ nature: 'files', default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.problems, ["'orders' is files; the destination accepts records"]);
  });

  it('the job may not ask for a source mode the source does not support', () => {
    const r = resolveCatalog([{ name: 'orders', source_sync_mode: 'incremental' }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.problems, ["'orders' asks for incremental; the source supports full_refresh"]);
  });

  it('the job may not ask for a destination mode the destination does not offer', () => {
    const r = resolveCatalog([{ name: 'orders', destination_sync_mode: 'append' }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.problems, ["'orders' asks for append; the destination offers append_dedup"]);
  });

  it('a destination that offers no sync mode is a problem for every collection', () => {
    const r = resolveCatalog(undefined, [offer()], { accepts: ['records'], sync_modes: [] });
    assert.deepEqual(r.problems, ["'orders': the destination offers no sync mode for this target"]);
  });

  it('incremental with no cursor anywhere is a problem', () => {
    const r = resolveCatalog([{ name: 'orders', source_sync_mode: 'incremental' }], [offer({ sync_modes: ['incremental'], default_primary_key: ['id'] })], append());
    assert.deepEqual(r.problems, ["'orders' is incremental and needs a cursor: set cursor, or the source has no default"]);
  });

  it('a configured cursor is used when the source has no default, and then incremental resolves', () => {
    const r = resolveCatalog(
      [{ name: 'orders', cursor: 'seq' }],
      [offer({ sync_modes: ['incremental'], default_primary_key: ['id'] })],
      dedup,
    );
    assert.deepEqual(r.problems, []);
    assert.equal(r.collections[0]?.cursor, 'seq');
  });

  it('append_dedup with no primary key anywhere is a problem', () => {
    const r = resolveCatalog(undefined, [offer()], dedup);
    assert.deepEqual(r.problems, ["'orders' is append_dedup and needs a primary key"]);
  });

  it('the job primary key wins over the source default', () => {
    const r = resolveCatalog([{ name: 'orders', primary_key: ['sku'] }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.collections[0]?.primary_key, ['sku']);
  });
});

describe('resolveCatalog: what is ignored or warned about, not refused (P7.2 D2, D4, D5)', () => {
  it('a source-defined cursor is used as is, and a configured cursor is a warning, not a problem', () => {
    const r = resolveCatalog(
      [{ name: 'orders', cursor: 'seq' }],
      [offer({ sync_modes: ['incremental'], source_defined_cursor: true, default_primary_key: ['id'] })],
      dedup,
    );
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.warnings, ["'orders': cursor is ignored, the source defines its own"]);
    assert.deepEqual(r.collections[0], {
      name: 'orders',
      source_sync_mode: 'incremental',
      destination_sync_mode: 'append_dedup',
      source_defined_cursor: true,
      primary_key: ['id'],
    });
  });

  it('a cursor on a full refresh is ignored with a warning', () => {
    const r = resolveCatalog([{ name: 'orders', cursor: 'seq' }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.deepEqual(r.warnings, ["'orders': cursor is ignored for full_refresh"]);
  });

  it('a primary key on a mode that does not dedup is ignored with a warning', () => {
    const r = resolveCatalog([{ name: 'orders', destination_sync_mode: 'append', primary_key: ['id'] }], [offer()], append());
    assert.deepEqual(r.problems, []);
    assert.equal(r.collections[0]?.primary_key, undefined);
    assert.deepEqual(r.warnings, ["'orders': primary_key is ignored unless the destination sync mode is append_dedup"]);
  });

  it('incremental with append is legal and warned: it can duplicate on a retried run (D5)', () => {
    const r = resolveCatalog(
      [{ name: 'orders', destination_sync_mode: 'append' }],
      [offer({ sync_modes: ['incremental'], default_cursor_field: 'updated_at' })],
      append(),
    );
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.warnings, ["'orders': incremental with append can duplicate rows on a retried run; append_dedup is the safe pair"]);
  });

  it('several problems come back together, so the operator sees them all at once', () => {
    const r = resolveCatalog([{ name: 'a' }, { name: 'b' }], [offer({ default_primary_key: ['id'] })], dedup);
    assert.equal(r.problems.length, 2);
  });
});
