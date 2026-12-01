import { Cron } from 'croner';
import type { Cadence, Job } from './config.ts';

// The shortest gap a source allows between runs, in seconds (P5.1 D7). Keyed by source type, so a new source is a
// type error until it has a floor. The Notion and Firecrawl floors arrive with those sources (P4.3, P4.4); until
// then `api` floors at 1s, the same as every source today (the connector's pace_ms is not a schedule floor).
const FLOOR_SECONDS: Record<Job['source']['type'], number> = { postgres: 1, s3: 1, api: 1 };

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
    const floor = FLOOR_SECONDS[job.source.type];
    return gap < floor
      ? [{ job: job.name, message: `runs every ${gap}s, under the ${floor}s floor for source ${job.source.type}` }]
      : [];
  });
}
