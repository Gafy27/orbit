import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { type Cadence, timezone, type Env } from './config.ts';
import { openDestination } from './destination.ts';
import { OrbitError, toOrbitError, type Where } from './error.ts';
import { type Ctx, type Log, type RunResult, type RunState, runJob } from './jobs.ts';
import { resolveJob } from './resolve.ts';
import { databaseSettings, poolFor, settingsOf } from './service_main.ts';
import { type Claim, serviceStore, type ServiceStore } from './service_pg.ts';
import { cadenceOfSpec, nextDue } from './schedule.ts';
import { openSource, type Json } from './source.ts';
import { ringFrom } from './vault.ts';
import { checkAtLeast } from './vault_pg.ts';

// P8.6. `orbit worker` replaces `orbit serve` in service mode. It asks the database which jobs are due, leases each one, runs it
// with the same run loop as file mode, and writes the result back. Any number of workers may run: a lease keeps one run per job.

// Every timing and limit is a setting, with its default here. Nothing else in this file names a number.
export const workerSettings = databaseSettings.extend({
  ORBIT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(4), // D3: jobs one worker runs at once
  ORBIT_WORKER_POLL_MS: z.coerce.number().int().min(100).default(5_000), // D1: how often the claim runs
  ORBIT_WORKER_JITTER: z.coerce.number().min(0).max(1).default(0.2), // D1: the poll varies by this share, so workers do not claim in step
  ORBIT_WORKER_LEASE_MS: z.coerce.number().int().min(1_000).default(60_000), // D1, D2: a lease a dead worker leaves behind
  ORBIT_WORKER_RENEW_MS: z.coerce.number().int().min(100).default(20_000), // D2: how often a run renews its lease
  ORBIT_WORKER_STOP_MS: z.coerce.number().int().min(0).default(120_000), // D6: the ECS stopTimeout; a run still going after it is left
  ORBIT_WORKER_CLAIM_FAILURE_MS: z.coerce.number().int().min(0).default(60_000), // D6: a claim failing this long ends the worker
  ORBIT_WORKER_BACKOFF_MIN_MS: z.coerce.number().int().min(1).default(30_000), // D3, P5.2 D2: the first delay after a failure
  ORBIT_WORKER_BACKOFF_MAX_MS: z.coerce.number().int().min(1).default(900_000), // P5.2 D2: the longest delay after a failure
  ORBIT_TIMEZONE: timezone.default('UTC'), // D1: cron ticks are read in this zone
})
  .refine((s) => s.ORBIT_WORKER_RENEW_MS < s.ORBIT_WORKER_LEASE_MS, {
    message: 'must be less than ORBIT_WORKER_LEASE_MS, or a lease runs out between two renewals',
    path: ['ORBIT_WORKER_RENEW_MS'],
  })
  .refine((s) => s.ORBIT_WORKER_BACKOFF_MIN_MS <= s.ORBIT_WORKER_BACKOFF_MAX_MS, {
    message: 'must not be more than ORBIT_WORKER_BACKOFF_MAX_MS',
    path: ['ORBIT_WORKER_BACKOFF_MIN_MS'],
  });
export type WorkerSettings = z.output<typeof workerSettings>;

// P5.2 D2: the delay after the n-th consecutive failure doubles from the minimum, up to the cap.
export const backoffMs = (failures: number, s: Pick<WorkerSettings, 'ORBIT_WORKER_BACKOFF_MIN_MS' | 'ORBIT_WORKER_BACKOFF_MAX_MS'>): number =>
  Math.min(s.ORBIT_WORKER_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1), s.ORBIT_WORKER_BACKOFF_MAX_MS);

export interface WorkerDeps {
  log: Log;
  stop: AbortSignal; // a shutdown request: no new claim, and each run ends at its next batch
  fetch?: typeof fetch;
  openSource?: Ctx['openSource'];
  openDestination?: Ctx['openDestination'];
  // Test seams. `pool` replaces the verified-TLS pool the production path builds; `store` replaces the store over it.
  pool?: Pool;
  store?: ServiceStore;
  holder?: string; // a fixed holder id; the default names this host and process
}

type Status = 'succeeded' | 'failed' | 'abandoned';

// A run that a shutdown or a lost lease ended is abandoned: its checkpoint stays where it was, and the job is due again (D2, D6).
const ABANDONED: Where[] = ['lease', 'stopped'];
const statusOf = (r: RunResult): Status => (r.reason !== undefined && ABANDONED.includes(r.reason) ? 'abandoned' : r.exit === 0 ? 'succeeded' : 'failed');

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const jittered = (ms: number, share: number): number => ms * (1 + share * (2 * Math.random() - 1));

// Resolves true when every promise settles within `ms`. The timer is cleared either way, so it never holds the process open.
async function settledWithin(ps: Promise<unknown>[], ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((ok) => {
    timer = setTimeout(() => ok(false), ms);
  });
  try {
    return await Promise.race([Promise.allSettled(ps).then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

// P8.4 D3: a resolved secret never reaches a log line or a run event, in any string it holds.
export function redact<T>(v: T, secrets: string[]): T {
  if (typeof v === 'string') return secrets.reduce((s, x) => s.split(x).join('[redacted]'), v) as T;
  if (Array.isArray(v)) return v.map((x) => redact(x, secrets)) as T;
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, secrets)])) as T;
  return v;
}

// The run's state in Postgres (P8.1 D4). The lease is the lock, so there is no file lock (D2); the checkpoint is written only by the holder.
const storedState = (store: ServiceStore, c: Claim, holder: string): RunState => ({
  load: () => store.loadCheckpoint(c.tenant_id, c.job),
  save: async (cursor) => {
    if (!(await store.saveCheckpoint(c.tenant_id, c.job, holder, cursor))) {
      throw new OrbitError('lease', `${c.job}: the lease is no longer this worker's, so the batch is not checkpointed`);
    }
  },
  rejects: (runId) => ({
    append: (rows) => (rows.length === 0 ? undefined : store.addRunEvents(c.tenant_id, runId, rows.map((r) => ({ event: 'reject', ...r }) as Json))),
  }),
  exclusive: (work) => work(),
});

// The run's log: each line goes to stdout and, redacted, into the run's events (P8.1 D5), in order. `flush` waits for the events.
function runSink(store: ServiceStore, c: Claim, log: Log) {
  let secrets: string[] = [];
  let queue: Promise<void> = Promise.resolve();
  const emit: Log = (event) => {
    const line = redact({ ...event, job: c.job, run_id: c.run_id }, secrets);
    log(line);
    queue = queue
      .then(() => store.addRunEvents(c.tenant_id, c.run_id, [line as Json]))
      .catch((e: unknown) => log({ event: 'warning', job: c.job, run_id: c.run_id, message: `run event not stored: ${errorText(e)}` }));
  };
  return {
    log: emit,
    flush: () => queue,
    setSecrets: (values: string[]) => {
      secrets = values.filter((v) => v !== '');
    },
  };
}

// P8.6 D1, D3: where a job is due after its run. An abandoned run changes nothing. A failure counts up and waits out its backoff
// (P5.2 D2), and a success clears the count. A manual job has no schedule to move.
export function afterRun(
  c: Claim,
  status: Status,
  cadence: Cadence | null,
  s: Pick<WorkerSettings, 'ORBIT_TIMEZONE' | 'ORBIT_WORKER_BACKOFF_MIN_MS' | 'ORBIT_WORKER_BACKOFF_MAX_MS'>,
  now: Date,
) {
  if (status === 'abandoned') return undefined;
  const failure_count = status === 'failed' ? c.failures + 1 : 0;
  let next_run_at = c.due;
  if (cadence !== null && c.due !== null) {
    next_run_at = nextDue(cadence, s.ORBIT_TIMEZONE, c.due, now);
    if (status === 'failed' && next_run_at !== null) {
      const retry = new Date(now.getTime() + backoffMs(failure_count, s));
      if (next_run_at < retry) next_run_at = retry;
    }
  }
  return { next_run_at, failure_count };
}

// `orbit worker` (P8.6). Runs until `stop`, then lets each run end at its next batch within the stop limit (D6). Returns 0 after a
// stop, and 1 when the claim has failed for longer than the limit, so the platform replaces the task.
export async function runWorker(env: Env, deps: WorkerDeps): Promise<number> {
  const s = settingsOf(workerSettings, env);
  const { log, stop } = deps;
  const keys = ringFrom(env).all; // a stored secret is opened with this ring; a worker without it cannot run a stored job (D5)
  const pool = deps.pool ?? poolFor(s, 'orbit/worker');
  pool.on('error', (e) => log({ event: 'worker.pool', message: e.message })); // an idle client that fails is replaced, not fatal
  const store = deps.store ?? serviceStore(pool, s.ORBIT_DATABASE_SCHEMA);
  const holder = deps.holder ?? `${hostname()}:${process.pid}:${randomUUID()}`;
  const halt = new AbortController(); // a failing claim ends the runs too, not only a stop
  const shutdown = AbortSignal.any([stop, halt.signal]);
  const running = new Map<string, Promise<void>>();
  let exit = 0;

  const runOne = async (c: Claim): Promise<void> => {
    const lease = new AbortController(); // aborts when a renewal finds the lease taken over
    const renew = setInterval(() => {
      store.renewLease(c.tenant_id, c.job, holder, s.ORBIT_WORKER_LEASE_MS).then(
        (held) => {
          if (!held) lease.abort();
        },
        (e: unknown) => log({ event: 'warning', job: c.job, run_id: c.run_id, message: `lease not renewed: ${errorText(e)}` }),
      );
    }, s.ORBIT_WORKER_RENEW_MS);
    const sink = runSink(store, c, log);
    let result: RunResult;
    try {
      const resolved = await resolveJob(store, keys, c.tenant_id, c.job);
      sink.setSecrets(resolved.values);
      // The account vault is in Postgres only once P8.4 lands; until then a source that reads an account cannot run here.
      if ('account' in resolved.job.source && resolved.job.source.account !== undefined) {
        throw new OrbitError('config', `job ${c.job}: its source reads a connected account, which the worker cannot read yet (P8.4)`);
      }
      const ctx: Ctx = {
        env: resolved.env,
        log: sink.log,
        stateDir: '', // unused: the state is Postgres (storedState) and no file is read
        openSource: deps.openSource ?? openSource,
        openDestination: deps.openDestination ?? openDestination,
        fetch: deps.fetch,
        state: storedState(store, c, holder),
        stop: AbortSignal.any([shutdown, lease.signal]),
      };
      result = await runJob(resolved.job, ctx, { runId: c.run_id });
    } catch (e) {
      const err = toOrbitError(e);
      sink.log({ event: 'failed', where: err.where, error: err.message });
      result = { exit: err.exit, reason: err.where, summary: {} };
    } finally {
      clearInterval(renew);
    }

    await sink.flush();
    const status = statusOf(result);
    await store
      .finishRun(c.tenant_id, c.run_id, {
        status,
        exit_code: result.exit,
        ...(result.reason !== undefined && { failure_class: result.reason }),
        summary: result.summary as Record<string, Json>,
      })
      .catch((e: unknown) => log({ event: 'warning', job: c.job, run_id: c.run_id, message: `run not recorded as ${status}: ${errorText(e)}` }));

    const cadence = cadenceOfSpec(c.spec);
    const next = afterRun(c, status, cadence, s, new Date());
    const released = await store.releaseJob(c.tenant_id, c.job, holder, next);
    if (!released) log({ event: 'warning', job: c.job, run_id: c.run_id, message: 'the lease was taken over before this run ended' });
  };

  try {
    const c = await pool.connect();
    try {
      await checkAtLeast(c, s.ORBIT_DATABASE_SCHEMA); // P8.1 D6: an older schema is refused
    } finally {
      c.release();
    }
    log({ event: 'worker', holder, concurrency: s.ORBIT_WORKER_CONCURRENCY, timezone: s.ORBIT_TIMEZONE });

    let failingSince: number | undefined;
    while (!stop.aborted) {
      try {
        const room = s.ORBIT_WORKER_CONCURRENCY - running.size;
        if (room > 0) {
          for (const c of await store.claimJobs(holder, room, s.ORBIT_WORKER_LEASE_MS)) {
            // A run never fails the loop: its own errors are logged here, and the slot is freed either way.
            const task = runOne(c)
              .catch((e: unknown) => log({ event: 'failed', job: c.job, run_id: c.run_id, where: 'state', error: errorText(e) }))
              .finally(() => running.delete(c.run_id));
            running.set(c.run_id, task);
          }
        }
        failingSince = undefined;
      } catch (e) {
        failingSince ??= Date.now();
        log({ event: 'warning', message: `claim failed: ${errorText(e)}` });
        if (Date.now() - failingSince >= s.ORBIT_WORKER_CLAIM_FAILURE_MS) {
          log({ event: 'failed', where: 'state', error: `the claim has failed for ${s.ORBIT_WORKER_CLAIM_FAILURE_MS} ms; the worker stops to be replaced` });
          exit = 1;
          break;
        }
      }
      // Wakes on the poll, or as soon as a run ends, so a freed slot is filled without waiting for the poll. The poll's timer is
      // cleared when a run ends first, so timers do not pile up.
      const wake = new AbortController();
      const poll = delay(jittered(s.ORBIT_WORKER_POLL_MS, s.ORBIT_WORKER_JITTER), undefined, { signal: AbortSignal.any([stop, wake.signal]) }).catch(() => undefined);
      await Promise.race([poll, ...running.values()]);
      wake.abort();
    }
  } finally {
    halt.abort();
    const drained = await settledWithin([...running.values()], s.ORBIT_WORKER_STOP_MS);
    if (!drained) {
      log({ event: 'warning', message: `${running.size} run(s) still going after ${s.ORBIT_WORKER_STOP_MS} ms; their leases run out and the next claim abandons them` });
      void pool.end().catch(() => undefined);
    } else {
      await pool.end().catch(() => undefined);
    }
  }
  return exit;
}
