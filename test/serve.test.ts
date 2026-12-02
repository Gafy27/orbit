import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { sourceCollection } from '../src/contract.ts';
import { loadConfig, type Job } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import { floorWarnings, nextTick, shortestGapSeconds, ticksDuring } from '../src/schedule.ts';
import { realClock, type Clock } from '../src/serve.ts';
import type { Source } from '../src/source.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0); // 2026-12-01T00:00:00Z

// ---- fixtures --------------------------------------------------------------

let dir: string;
let events: Record<string, unknown>[];
const log = (e: Record<string, unknown>) => void events.push(e);
const env = () => ({
  ORBIT_CONFIG: join(dir, 'orbit.config.yaml'),
  ORBIT_STATE_DIR: join(dir, 'state'),
  SOURCE_DATABASE_URL: 'postgres://unused', // the postgres jobs name this variable; the tests pass a fake source
});
const named = (event: string, job?: string) => events.filter((e) => e.event === event && (job === undefined || e.job === job));

// Cosmos answers /describe with an upsert table. Runs never POST: the sources below have no rows.
const upsert = {
  kind: 'operational', write_mode: 'upsert', key: ['id'], columns: [{ name: 'id', type: 'text' }], schema_revision: 1, limits: { max_body_rows: 1000 },
};
const fetchDescribe = (async () => new Response(JSON.stringify(upsert), { status: 200 })) as typeof fetch;
// The one collection every fake source offers: orders, keyed by id (P7.2 D1).
const offers = () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })];
const empty: Source = { catalog: offers, async *batches() {} };

// Runs `fn` with the pid of another live process on this host. A lock naming it is held, not stale.
async function withOtherProcess<T>(fn: (pid: number) => Promise<T>): Promise<T> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    return await fn(child.pid ?? 0);
  } finally {
    child.kill();
  }
}

// A clock that moves only when the scheduler sleeps, or when a fake run takes time. Reaching `horizon` ends serve.
function fakeClock(start: number, horizon: number, stop: AbortController) {
  let t = start;
  const clock: Clock = {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      if (t >= horizon) stop.abort();
    },
  };
  return { clock, advance: (ms: number) => void (t += ms) };
}

const job = (name: string, schedule: string) => `  - name: ${name}
    source: { type: postgres, table: public.${name}, watermark: updated_at, key: [id] }
    target: { type: cosmos, base_url: http://127.0.0.1:9, org: acme, table: ${name} }
    ${schedule}
`;

function writeConfig(top: string, jobs: string[]): void {
  writeFileSync(join(dir, 'orbit.config.yaml'), `${top}jobs:\n${jobs.join('')}`);
}

// Runs `orbit serve` with a fake clock. The `stop` controller is aborted by the clock at `horizon`.
async function serveUntil(horizon: number, argv: string[] = [], source: (job: Job) => Source = () => empty, start = T0) {
  const stop = new AbortController();
  const { clock, advance } = fakeClock(start, horizon, stop);
  const code = await main(['serve', ...argv], {
    env: env(), log, openSource: source, fetch: fetchDescribe, stop: stop.signal, clock, random: () => 0,
  });
  return { code, advance };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-serve-'));
  events = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ---- config ----------------------------------------------------------------

describe('schedule config', () => {
  const load = (yaml: string) => {
    writeFileSync(join(dir, 'c.yaml'), yaml);
    return loadConfig(join(dir, 'c.yaml'));
  };
  const rejects = (yaml: string) =>
    assert.throws(() => load(yaml), (e: unknown) => e instanceof OrbitError && e.where === 'config');
  const cadenceOf = (yaml: string, name = 'a') => load(yaml).jobs.find((j) => j.name === name)?.cadence;
  const body = (extra: string, jobExtra: string) =>
    `${extra}jobs:\n  - name: a\n    source: { type: postgres, table: t, key: [id] }\n    target: { type: cosmos, base_url: http://127.0.0.1:9, org: o, table: t }\n    ${jobExtra}\n`;

  it('reads the interval and the cron schedule of a job as seconds and an expression', () => {
    assert.deepEqual(cadenceOf(body('', 'interval: 5m')), { kind: 'interval', seconds: 300 });
    assert.deepEqual(cadenceOf(body('', 'schedule: "15 * * * *"')), { kind: 'cron', expression: '15 * * * *' });
  });

  it('applies a default when the job names neither, and the job value wins over the default', () => {
    assert.deepEqual(cadenceOf(body('default_interval: 1h\n', '')), { kind: 'interval', seconds: 3600 });
    assert.deepEqual(cadenceOf(body('default_schedule: "0 * * * *"\n', '')), { kind: 'cron', expression: '0 * * * *' });
    assert.deepEqual(cadenceOf(body('default_interval: 1h\n', 'schedule: "5 * * * *"')), { kind: 'cron', expression: '5 * * * *' });
  });

  it('treats a manual job as unscheduled, even under a default', () => {
    assert.equal(cadenceOf(body('default_interval: 1h\n', 'manual: true')), null);
  });

  it('leaves a job with no schedule and no default unscheduled, and defaults the timezone to UTC', () => {
    assert.equal(cadenceOf(body('', '')), null);
    assert.equal(load(body('', '')).timezone, 'UTC');
    assert.equal(load(body('timezone: America/Buenos_Aires\n', '')).timezone, 'America/Buenos_Aires');
  });

  it('rejects two schedule fields on one job, or two defaults', () => {
    rejects(body('', 'interval: 5m\n    schedule: "0 * * * *"'));
    rejects(body('default_interval: 1h\ndefault_schedule: "0 * * * *"\n', ''));
  });

  it('rejects a manual job that also names a schedule', () => {
    rejects(body('', 'manual: true\n    interval: 5m'));
  });

  it('rejects a bad duration, an interval under one second, and a bad cron expression', () => {
    rejects(body('', 'interval: 5x'));
    rejects(body('', 'interval: 0s'));
    rejects(body('', 'interval: 5'));
    rejects(body('', 'schedule: "61 * * * *"'));
    rejects(body('', 'schedule: "* * * *"')); // four fields
    rejects(body('', 'schedule: "0 0 * * * *"')); // six fields
  });

  it('rejects an unknown timezone', () => {
    rejects(body('timezone: Mars/Olympus\n', ''));
  });

  it('reserves the name serve, which the serve lock takes', () => {
    writeFileSync(join(dir, 'c.yaml'), body('', '').replace('name: a', 'name: serve'));
    assert.throws(() => loadConfig(join(dir, 'c.yaml')), /reserved/);
  });
});

// ---- schedule arithmetic ----------------------------------------------------

describe('schedule arithmetic', () => {
  it('an interval is due the interval after the end of the last attempt', () => {
    const next = nextTick({ kind: 'interval', seconds: 300 }, 'UTC');
    assert.equal(next(new Date(T0))?.getTime(), T0 + 5 * MIN);
  });

  it('a cron tick is read in the configured timezone', () => {
    // 10:00Z is 07:00 in Buenos Aires; the next ":15" there is 10:15Z.
    const next = nextTick({ kind: 'cron', expression: '15 * * * *' }, 'America/Buenos_Aires');
    assert.equal(next(new Date('2026-12-01T10:00:00Z'))?.toISOString(), '2026-12-01T10:15:00.000Z');
  });

  it('counts the cron ticks a run skipped, and none for an interval', () => {
    const start = new Date(T0);
    const end = new Date(T0 + 25 * MIN);
    assert.equal(ticksDuring({ kind: 'cron', expression: '*/10 * * * *' }, 'UTC', start, end), 2); // 00:10 and 00:20
    assert.equal(ticksDuring({ kind: 'interval', seconds: 600 }, 'UTC', start, end), 0);
  });

  it('finds the shortest gap between cron ticks', () => {
    assert.equal(shortestGapSeconds({ kind: 'cron', expression: '*/15 * * * *' }, 'UTC', new Date(T0)), 900);
    assert.equal(shortestGapSeconds({ kind: 'cron', expression: '0,1 * * * *' }, 'UTC', new Date(T0)), 60);
    assert.equal(shortestGapSeconds({ kind: 'interval', seconds: 300 }, 'UTC', new Date(T0)), 300);
  });

  it('warns about nothing today: postgres and s3 floor at one second, which the duration rule already enforces', () => {
    const jobs = loadConfig(writeOne('interval: 1s')).jobs;
    assert.deepEqual(floorWarnings(jobs, 'UTC', new Date(T0)), []);
  });
});

function writeOne(schedule: string): string {
  writeFileSync(join(dir, 'one.yaml'), `jobs:\n${job('a', schedule)}`);
  return join(dir, 'one.yaml');
}

// ---- serve -----------------------------------------------------------------

describe('orbit serve', () => {
  it('runs an interval job once per interval, measured from the end of the last run', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    const { code } = await serveUntil(T0 + 16 * MIN);
    assert.equal(code, 0);
    assert.equal(named('summary', 'orders').length, 4); // at 0, 5, 10 and 15 minutes
    assert.deepEqual(named('serve')[0], { event: 'serve', timezone: 'UTC', scheduled: ['orders'], manual: [] });
  });

  it('skips the cron ticks a long run covered, logs them, and does not pay them back', async () => {
    writeConfig('', [job('slow', 'schedule: "*/10 * * * *"')]);
    let slowFirst = true;
    let advance = (_: number) => {};
    const source = (): Source => ({
      catalog: offers,
      async *batches() {
        if (slowFirst) {
          slowFirst = false;
          advance(25 * MIN); // the first run takes 25 minutes, past the 00:10 and 00:20 ticks
        }
      },
    });
    const stop = new AbortController();
    const fake = fakeClock(T0, T0 + 31 * MIN, stop);
    advance = fake.advance;
    await main(['serve'], { env: env(), log, openSource: source, fetch: fetchDescribe, stop: stop.signal, clock: fake.clock, random: () => 0 });

    assert.deepEqual(named('skipped', 'slow')[0], { event: 'skipped', job: 'slow', reason: 'running', ticks: 2 });
    // The runs start at 00:00 and 00:30: the next tick after the 00:25 end, not a burst of queued runs.
    assert.equal(named('summary', 'slow').length, 2);
  });

  it('skips a tick whose job lock another process holds, without a failed run or a summary', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    mkdirSync(join(dir, 'state'), { recursive: true });
    await withOtherProcess(async (pid) => {
      writeFileSync(join(dir, 'state', 'orders.lock'), JSON.stringify({ pid, host: hostname(), started_at: new Date().toISOString() }));
      await serveUntil(T0 + 11 * MIN);
    });
    assert.equal(named('skipped', 'orders').length, 3); // at 0, 5 and 10 minutes
    assert.deepEqual(named('skipped', 'orders')[0], { event: 'skipped', job: 'orders', reason: 'locked' });
    assert.equal(named('summary').length, 0);
    assert.equal(named('failed').length, 0);
  });

  it('never starts a manual job, and says so once when one is named', async () => {
    writeConfig('default_interval: 5m\n', [job('orders', ''), job('archive', 'manual: true')]);
    const seen: string[] = [];
    await serveUntil(T0 + 6 * MIN, [], (j) => {
      seen.push(j.name);
      return empty;
    });
    assert.ok(seen.every((n) => n === 'orders'));
    assert.deepEqual(named('serve')[0], { event: 'serve', timezone: 'UTC', scheduled: ['orders'], manual: ['archive'] });

    // Named alone, archive leaves nothing to schedule: serve waits on the real clock until it is stopped.
    events = [];
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    assert.equal(await main(['serve', 'archive'], { env: env(), log, fetch: fetchDescribe, stop: stop.signal, clock: realClock }), 0);
    assert.deepEqual(named('skipped', 'archive'), [{ event: 'skipped', job: 'archive', reason: 'manual' }]);
    assert.equal(named('summary').length, 0);
  });

  it('stays up with only manual jobs until it is asked to stop', async () => {
    writeConfig('', [job('archive', 'manual: true')]);
    const stop = new AbortController();
    let finished = false;
    const run = main(['serve'], { env: env(), log, fetch: fetchDescribe, stop: stop.signal, clock: realClock, random: () => 0 })
      .then((code) => {
        finished = true;
        return code;
      });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(finished, false);
    stop.abort();
    assert.equal(await run, 0);
  });

  it('as a real process, stays running with only manual jobs until it is signalled', async () => {
    // In-process tests are kept alive by the test runner, so this one starts the actual CLI.
    writeConfig('', [job('archive', 'manual: true')]);
    const child = spawn(process.execPath, [new URL('../src/orbit.ts', import.meta.url).pathname, 'serve'], {
      env: { ...process.env, ...env() },
      stdio: 'ignore',
    });
    let exit: number | null | undefined;
    child.on('exit', (code) => {
      exit = code;
    });
    await delay(1_500);
    assert.equal(exit, undefined, 'serve exited on its own');
    child.kill('SIGINT');
    while (exit === undefined) await delay(20);
    assert.equal(existsSync(join(dir, 'state', 'serve.lock')), false);
  });

  it('holds one process lock for its life and releases it on a clean stop', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    const lock = join(dir, 'state', 'serve.lock');
    const stop = new AbortController();
    const fake = fakeClock(T0, T0 + 1 * MIN, stop);
    let heldDuringRun = false;
    const source = (): Source => ({
      catalog: offers,
      async *batches() {
        heldDuringRun = existsSync(lock);
      },
    });
    await main(['serve'], { env: env(), log, openSource: source, fetch: fetchDescribe, stop: stop.signal, clock: fake.clock, random: () => 0 });
    assert.equal(heldDuringRun, true);
    assert.equal(existsSync(lock), false);
  });

  it('exits 3 when another live serve holds the process lock, and runs nothing', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    mkdirSync(join(dir, 'state'), { recursive: true });
    const code = await withOtherProcess((pid) => {
      writeFileSync(join(dir, 'state', 'serve.lock'), JSON.stringify({ pid, host: hostname(), started_at: new Date().toISOString() }));
      return main(['serve'], { env: env(), log, fetch: fetchDescribe });
    });
    assert.equal(code, 3);
    assert.equal(named('failed')[0]?.where, 'locked');
    assert.equal(named('summary').length, 0);
  });

  it('exits 2 for a bad schedule before taking the lock', async () => {
    writeConfig('', [job('orders', 'interval: 5m\n    schedule: "0 * * * *"')]);
    assert.equal(await main(['serve'], { env: env(), log }), 2);
    assert.match(String(named('failed')[0]?.error), /interval or schedule, not both/);
    assert.equal(existsSync(join(dir, 'state', 'serve.lock')), false);
  });

  it('takes over a lock an earlier process left under its own pid, as a restarted container does', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(join(dir, 'state', 'serve.lock'), JSON.stringify({ pid: process.pid, host: hostname(), started_at: new Date().toISOString() }));
    writeFileSync(join(dir, 'state', 'orders.lock'), JSON.stringify({ pid: process.pid, host: hostname(), started_at: new Date().toISOString() }));
    const { code } = await serveUntil(T0 + 1 * MIN);
    assert.equal(code, 0);
    assert.equal(named('summary', 'orders').length, 1);
  });

  it('takes over a serve lock left by a dead process on this host', async () => {
    writeConfig('', [job('orders', 'interval: 5m')]);
    mkdirSync(join(dir, 'state'), { recursive: true });
    // pid 2^22 is above the kernel's pid limit, so it is dead.
    writeFileSync(join(dir, 'state', 'serve.lock'), JSON.stringify({ pid: 4_194_304, host: hostname(), started_at: new Date().toISOString() }));
    const { code } = await serveUntil(T0 + 1 * MIN);
    assert.equal(code, 0);
  });
});
