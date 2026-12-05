import { setTimeout as delay } from 'node:timers/promises';
import type { Cadence, Job } from './config.ts';
import { runJob, type Ctx } from './jobs.ts';
import { nextTick, ticksDuring } from './schedule.ts';

// The clock is a seam: tests drive time without waiting. `sleep` returns early when `stop` aborts.
export interface Clock {
  now(): number;
  sleep(ms: number, stop: AbortSignal): Promise<void>;
}

// setTimeout overflows past 2^31 - 1 ms, so a long wait (a cron tick months away) is split into steps.
const MAX_TIMER_MS = 2 ** 31 - 1;
export const realClock: Clock = {
  now: () => Date.now(),
  async sleep(ms, stop) {
    let left = ms;
    while (left > 0 && !stop.aborted) {
      const step = Math.min(left, MAX_TIMER_MS);
      await delay(step, undefined, { signal: stop }).catch(() => undefined); // an abort rejects; the loop then ends
      left -= step;
    }
  },
};

// Spreads the first due runs after start, so they do not all reach a destination at once (P5.1 D6).
const FIRST_RUN_JITTER_MS = 30_000;

export interface ServeOpts {
  timezone: string;
  stop: AbortSignal; // a shutdown request; P5.2 wires the signals to it
  clock?: Clock;
  random?: () => number;
  accounts?: () => Promise<void>; // the daily account check (P6.6 D5); absent when no account is configured
}

// P6.6 D5: the account check runs once a day, from start, for as long as serve runs.
const ACCOUNT_CHECK_MS = 24 * 60 * 60_000;

type Scheduled = Job & { cadence: Cadence };

// Runs until `stop` aborts. Each scheduled job has its own loop, so one job never starts or stops another (P5.1 D4).
// With no scheduled jobs it still waits: a serve with only manual jobs stays up (P5.1 D2).
export async function serve(jobs: Job[], ctx: Ctx, opts: ServeOpts): Promise<void> {
  const scheduled = jobs.filter((j): j is Scheduled => j.cadence !== null);
  ctx.log({
    event: 'serve',
    timezone: opts.timezone,
    scheduled: scheduled.map((j) => j.name),
    manual: jobs.filter((j) => j.cadence === null).map((j) => j.name),
  });

  // A loop that throws stops the others, then the error is rethrown once every in-flight run has finished.
  const halt = new AbortController();
  const stop = AbortSignal.any([opts.stop, halt.signal]);
  const loopOpts: LoopOpts = { timezone: opts.timezone, clock: opts.clock ?? realClock, random: opts.random ?? Math.random, stop };
  const loops = scheduled.map((job) =>
    scheduleJob(job, ctx, loopOpts).catch((e: unknown) => {
      halt.abort();
      throw e;
    }),
  );
  if (opts.accounts) loops.push(dailyAccounts(opts.accounts, loopOpts));
  // With nothing scheduled, no timer keeps Node running, so hold one open until stop (P5.1 D2).
  const keepAlive = setInterval(() => undefined, MAX_TIMER_MS);
  const outcomes = await Promise.allSettled([untilStopped(stop), ...loops]).finally(() => clearInterval(keepAlive));
  const failure = outcomes.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;
}

interface LoopOpts {
  timezone: string;
  clock: Clock;
  random: () => number;
  stop: AbortSignal;
}

async function scheduleJob(job: Scheduled, ctx: Ctx, o: LoopOpts): Promise<void> {
  const next = nextTick(job.cadence, o.timezone);
  let due = o.clock.now() + o.random() * FIRST_RUN_JITTER_MS;
  for (;;) {
    while (!o.stop.aborted && o.clock.now() < due) await o.clock.sleep(due - o.clock.now(), o.stop);
    if (o.stop.aborted) return;

    const start = new Date(o.clock.now());
    await runJob(job, ctx, { onLocked: 'skip' }); // a run's failure is logged and never leaves this loop (P5.2)
    const end = new Date(o.clock.now());

    const missed = ticksDuring(job.cadence, o.timezone, start, end);
    if (missed > 0) ctx.log({ event: 'skipped', job: job.name, reason: 'running', ticks: missed });

    const at = next(end);
    if (at === null) {
      ctx.log({ event: 'warning', job: job.name, message: 'the schedule has no future run; the job stops being scheduled' });
      return;
    }
    due = at.getTime();
  }
}

// The account check does not raise (grant.ts refreshIdle logs its failures), so one bad account cannot stop serve.
async function dailyAccounts(check: () => Promise<void>, o: LoopOpts): Promise<void> {
  for (;;) {
    await check();
    await o.clock.sleep(ACCOUNT_CHECK_MS, o.stop);
    if (o.stop.aborted) return;
  }
}

const untilStopped = (stop: AbortSignal) =>
  new Promise<void>((done) => {
    if (stop.aborted) done();
    else stop.addEventListener('abort', () => done(), { once: true });
  });
