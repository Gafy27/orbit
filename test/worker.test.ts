import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OrbitError } from '../src/error.ts';
import { settingsOf } from '../src/service_main.ts';
import type { Claim } from '../src/service_pg.ts';
import { cadenceOfSpec, nextDue } from '../src/schedule.ts';
import { afterRun, backoffMs, redact, workerSettings } from '../src/worker.ts';

// P8.6 without a database: the settings, the schedule arithmetic, the backoff, the plan after a run, and redaction.

const at = (iso: string) => new Date(iso);
const base = { ORBIT_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/orbit', ORBIT_DATABASE_CA_FILE: '/ca.pem' };
const config = (fn: () => unknown) => assert.throws(fn, (e) => e instanceof OrbitError && e.where === 'config');
const claimOf = (over: Partial<Claim> = {}): Claim => ({
  tenant_id: '00000000-0000-4000-8000-000000000001',
  job: 'orders',
  spec: { interval: '1h' },
  due: at('2026-12-06T10:00:00Z'),
  failures: 0,
  run_id: '00000000-0000-4000-8000-000000000002',
  ...over,
});

describe('worker settings (P8.6): every value has a default, and each one is checked', () => {
  it('a worker starts from the database settings alone, with the defaults of P8.6', () => {
    const s = settingsOf(workerSettings, base);
    assert.deepEqual(
      [s.ORBIT_WORKER_CONCURRENCY, s.ORBIT_WORKER_POLL_MS, s.ORBIT_WORKER_LEASE_MS, s.ORBIT_WORKER_RENEW_MS, s.ORBIT_WORKER_STOP_MS],
      [4, 5_000, 60_000, 20_000, 120_000],
    );
    assert.deepEqual([s.ORBIT_WORKER_CLAIM_FAILURE_MS, s.ORBIT_WORKER_BACKOFF_MIN_MS, s.ORBIT_WORKER_BACKOFF_MAX_MS], [60_000, 30_000, 900_000]);
    assert.equal(s.ORBIT_TIMEZONE, 'UTC');
    assert.equal(s.ORBIT_DATABASE_POOL, 5);
  });

  it('a value from the environment replaces its default, as a number', () => {
    const s = settingsOf(workerSettings, { ...base, ORBIT_WORKER_CONCURRENCY: '12', ORBIT_TIMEZONE: 'America/Buenos_Aires' });
    assert.equal(s.ORBIT_WORKER_CONCURRENCY, 12);
    assert.equal(s.ORBIT_TIMEZONE, 'America/Buenos_Aires');
  });

  it('a renewal that cannot land before the lease runs out is refused', () => {
    config(() => settingsOf(workerSettings, { ...base, ORBIT_WORKER_RENEW_MS: '60000', ORBIT_WORKER_LEASE_MS: '60000' }));
  });

  it('a concurrency below one, a timezone that does not exist and a backoff above its cap are refused', () => {
    config(() => settingsOf(workerSettings, { ...base, ORBIT_WORKER_CONCURRENCY: '0' }));
    config(() => settingsOf(workerSettings, { ...base, ORBIT_TIMEZONE: 'Mars/Olympus' }));
    config(() => settingsOf(workerSettings, { ...base, ORBIT_WORKER_BACKOFF_MIN_MS: '60000', ORBIT_WORKER_BACKOFF_MAX_MS: '30000' }));
  });

  it('the database URL must be a postgres URL, and a worker without one does not start', () => {
    config(() => settingsOf(workerSettings, { ORBIT_DATABASE_URL: 'https://example.com', ORBIT_DATABASE_CA_FILE: '/ca.pem' }));
    config(() => settingsOf(workerSettings, { ORBIT_DATABASE_CA_FILE: '/ca.pem' }));
  });
});

describe('the backoff after a failure (P5.2 D2, P8.6 D3)', () => {
  const s = { ORBIT_WORKER_BACKOFF_MIN_MS: 30_000, ORBIT_WORKER_BACKOFF_MAX_MS: 900_000 };
  it('doubles from the minimum after each consecutive failure, up to the cap', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backoffMs(n, s)), [30_000, 60_000, 120_000, 240_000, 480_000, 900_000]);
    assert.equal(backoffMs(40, s), 900_000);
  });
});

describe('the next due time (P8.6 D1)', () => {
  const tz = 'UTC';
  it('an interval counts from the scheduled time, so a long run does not move it', () => {
    assert.equal(nextDue({ kind: 'interval', seconds: 3600 }, tz, at('2026-12-06T10:00:00Z'), at('2026-12-06T10:45:00Z'))?.toISOString(), '2026-12-06T11:00:00.000Z');
  });

  it('a window missed while no worker ran gives one run, not a backlog', () => {
    assert.equal(nextDue({ kind: 'interval', seconds: 3600 }, tz, at('2026-12-06T10:00:00Z'), at('2026-12-06T12:30:00Z'))?.toISOString(), '2026-12-06T13:00:00.000Z');
  });

  it('a run that ends at the very instant it was due moves to the following window', () => {
    assert.equal(nextDue({ kind: 'interval', seconds: 3600 }, tz, at('2026-12-06T10:00:00Z'), at('2026-12-06T10:00:00Z'))?.toISOString(), '2026-12-06T11:00:00.000Z');
  });

  it('a cron job moves to its next clock match after the finish, read in UTC', () => {
    assert.equal(nextDue({ kind: 'cron', expression: '0 * * * *' }, tz, at('2026-12-06T10:00:00Z'), at('2026-12-06T10:20:00Z'))?.toISOString(), '2026-12-06T11:00:00.000Z');
  });

  it('a job not yet due keeps its due time', () => {
    assert.equal(nextDue({ kind: 'interval', seconds: 3600 }, tz, at('2026-12-06T11:00:00Z'), at('2026-12-06T10:30:00Z'))?.toISOString(), '2026-12-06T11:00:00.000Z');
  });
});

describe('the cadence a stored job declares (P8.6)', () => {
  it('an interval, a cron schedule, or neither (manual)', () => {
    assert.deepEqual(cadenceOfSpec({ interval: '30m', source: {} }), { kind: 'interval', seconds: 1800 });
    assert.deepEqual(cadenceOfSpec({ schedule: '0 * * * *' }), { kind: 'cron', expression: '0 * * * *' });
    assert.equal(cadenceOfSpec({ manual: true }), null);
  });
});

describe('the plan after a run (P8.6 D1, D3)', () => {
  const s = { ORBIT_TIMEZONE: 'UTC', ORBIT_WORKER_BACKOFF_MIN_MS: 30_000, ORBIT_WORKER_BACKOFF_MAX_MS: 900_000 } as const;
  const now = at('2026-12-06T10:05:00Z');
  const scheduled = { kind: 'interval' as const, seconds: 3600 };

  it('a success moves a scheduled job to its next window and clears the failure count', () => {
    const plan = afterRun(claimOf({ failures: 3 }), 'succeeded', scheduled, s, now);
    assert.deepEqual(plan, { next_run_at: at('2026-12-06T11:00:00Z'), failure_count: 0 });
  });

  it('a failure counts up; the next run is the later of the window and the backoff', () => {
    // The window (11:00) is later than the backoff (10:05:30): the window wins.
    const first = afterRun(claimOf({ failures: 0 }), 'failed', scheduled, s, now);
    assert.equal(first?.failure_count, 1);
    assert.equal(first?.next_run_at?.toISOString(), '2026-12-06T11:00:00.000Z');
    // A minute interval: the window (10:06) is earlier than the third backoff (2 min, so 10:07): the backoff wins.
    const soon = afterRun(claimOf({ due: at('2026-12-06T10:00:00Z'), failures: 2 }), 'failed', { kind: 'interval', seconds: 60 }, s, now);
    assert.equal(soon?.failure_count, 3);
    assert.equal(soon?.next_run_at?.toISOString(), '2026-12-06T10:07:00.000Z');
  });

  it('an abandoned run changes nothing, so the job is due again', () => {
    assert.equal(afterRun(claimOf(), 'abandoned', scheduled, s, now), undefined);
  });

  it('a manual job keeps no due time, and a failure still counts', () => {
    assert.deepEqual(afterRun(claimOf({ due: null }), 'failed', null, s, now), { next_run_at: null, failure_count: 1 });
  });
});

describe('redaction (P8.4 D3)', () => {
  it('replaces each secret value in every string, at any depth', () => {
    const out = redact({ event: 'failed', error: 'cannot open postgres://u:hunter2@db', nested: { list: ['hunter2', 3] } }, ['hunter2']);
    assert.deepEqual(out, { event: 'failed', error: 'cannot open postgres://u:[redacted]@db', nested: { list: ['[redacted]', 3] } });
  });

  it('leaves the event alone when there is no secret to hide', () => {
    assert.deepEqual(redact({ rows: 2 }, []), { rows: 2 });
  });
});
