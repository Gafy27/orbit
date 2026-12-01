import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planRequests } from '../src/cosmos.ts';
import type { Item } from '../src/source.ts';

// P1.2 D2 as amended by P4.2 D7: rows are packed in order, and a row too large for any request is rejected, never cut.

const d = { key: ['id'], limits: {} };
const item = (id: number, t: string): Item => ({ row: { id, t }, source_ref: `row:${id}` });

describe('request planning (P1.2 D2, P4.2 D7)', () => {
  it('a row that cannot fit a request alone is rejected as row_too_large, and the rows around it are still sent', () => {
    const plan = planRequests(d, [item(1, 'x'), item(2, 'y'.repeat(100)), item(3, 'z')], 60);
    assert.deepEqual(plan.rejected, [{ source_ref: 'row:2', reason: 'row_too_large' }]);
    assert.deepEqual(plan.requests.flat().map((i) => i.source_ref), ['row:1', 'row:3']);
  });

  it('a row that is never sent is never cut: no request holds part of a row', () => {
    const plan = planRequests(d, [item(1, 'y'.repeat(100))], 60);
    assert.deepEqual(plan.requests, []);
    assert.equal(plan.rejected.length, 1);
  });

  it('nothing is rejected when every row fits', () => {
    const plan = planRequests(d, [item(1, 'x'), item(2, 'y')], 1_000);
    assert.deepEqual(plan.rejected, []);
    assert.equal(plan.requests.flat().length, 2);
  });
});
