import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';

// P9.1 D3. The repository's own orbit.config.yaml is the one real config the core must keep loading: a job names its source
// and target by the same types it always did, and its accounts are checked against the source that reads them.
describe('the repository config (P9.1 D3)', () => {
  it('loads as it is, and every job keeps its source and target types', () => {
    const cfg = loadConfig(join(import.meta.dirname, '..', 'orbit.config.yaml'));
    assert.ok(cfg.jobs.length > 0);
    const machines = cfg.jobs.find((j) => j.name === 'agentbase_machines');
    assert.equal(machines?.target.type, 'cosmos');
    assert.equal(machines?.source.type, 'postgres');
    const iris = cfg.jobs.find((j) => j.name === 'iris_new_york_1');
    assert.equal(iris?.source.type, 'api', 'a Sheets job is an API source with the sheets connector');
  });
});
