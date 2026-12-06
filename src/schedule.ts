import { Cron } from 'croner';
import { z } from 'zod';
import { type Cadence, duration, type Job } from './config.ts';
import { SOURCES } from './source.ts';

// Cron ticks sampled to find the shortest gap. Ordinary expressions repeat well within this many ticks.
const SAMPLE_TICKS = 200;

// The next due time after a given instant, or null when a cron expression never matches again.
export type Next = (after: Date) => Date | null;

// An interval counts from the end of the last attempt. Cron uses the next matching clock time (P5.1 D6).
export function nextTick(cadence: Cadence, timezone: string): Next {
  if (cadence.kind === 'interval') return (after) => new Date(after.getTime() + cadence.seconds * 1000);
  const cron = new Cron(cadence.expression, { timezone, paused: true });
  return (after) => cron.nextRun(after);
}

// Cron ticks that fell strictly inside a run (P5.1 D6). They are skipped and logged, never queued. An interval never skips:
// its next run is measured from the end of the run, so it has no ticks to miss.
export function ticksDuring(cadence: Cadence, timezone: string, start: Date, end: Date): number {
  if (cadence.kind === 'interval') return 0;
  const next = nextTick(cadence, timezone);
  let count = 0;
  for (let t = next(start); t !== null && t < end; t = next(t)) count++;
  return count;
}

// P8.6 D1: the next due time after a run that was due at `scheduled` and ends at `now`. An interval counts from the scheduled time,
// not from the finish, so a long run does not drift it. Ticks that passed during the run, or while no worker ran, are skipped: one
// run, not a backlog. A cron expression names clock times, so its next match after `now` is the same rule. Not yet due: unchanged.
export function nextDue(cadence: Cadence, timezone: string, scheduled: Date, now: Date): Date | null {
  if (scheduled > now) return scheduled;
  if (cadence.kind === 'cron') return nextTick(cadence, timezone)(now);
  const step = cadence.seconds * 1000;
  return new Date(scheduled.getTime() + (Math.floor((now.getTime() - scheduled.getTime()) / step) + 1) * step);
}

// The schedule a stored job's spec declares (P8.6). A spec with neither field is manual (P5.1 D2).
const scheduleFields = z.object({ interval: z.string().optional(), schedule: z.string().optional() });
export function cadenceOfSpec(spec: unknown): Cadence | null {
  const s = scheduleFields.parse(spec);
  if (s.interval !== undefined) return { kind: 'interval', seconds: duration.parse(s.interval) };
  if (s.schedule !== undefined) return { kind: 'cron', expression: s.schedule };
  return null;
}

// The shortest gap between two runs, in seconds: the interval, or the closest pair of cron ticks from `now`.
export function shortestGapSeconds(cadence: Cadence, timezone: string, now: Date): number {
  if (cadence.kind === 'interval') return cadence.seconds;
  const next = nextTick(cadence, timezone);
  let gap = Number.POSITIVE_INFINITY;
  let prev: Date | null = now;
  for (let i = 0; i < SAMPLE_TICKS && prev !== null; i++) {
    const t = next(prev);
    if (t !== null) gap = Math.min(gap, (t.getTime() - prev.getTime()) / 1000);
    prev = t;
  }
  return gap;
}

// One warning per scheduled job that runs more often than its source allows (P5.1 D7). It never stops the start.
export function floorWarnings(jobs: Job[], timezone: string, now = new Date()): { job: string; message: string }[] {
  return jobs.flatMap((job) => {
    if (job.cadence === null) return [];
    const gap = shortestGapSeconds(job.cadence, timezone, now);
    const floor = SOURCES[job.source.type].floorSeconds; // each source declares its own floor (P5.1 D7)
    return gap < floor
      ? [{ job: job.name, message: `runs every ${gap}s, under the ${floor}s floor for source ${job.source.type}` }]
      : [];
  });
}
