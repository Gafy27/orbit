import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Env, Job } from './config.ts';
import { cosmosClient, planRequests, replayUnsafe, type Describe, type RetryInput, type RetryNotice, type Sent } from './cosmos.ts';
import { OrbitError, toOrbitError } from './error.ts';
import { rowMapper } from './mapping.ts';
import { rejectLog, type Reject } from './rejects.ts';
import { readsStrings } from './sources/s3.ts';
import type { Batch, Item, Json, Source } from './source.ts';
import { loadCursor, resetState, saveCursor, withLock } from './state.ts';

export type Log = (event: Record<string, unknown>) => void;

export interface Ctx {
  env: Env;
  log: Log;
  stateDir: string;
  openSource: (job: Job, env: Env) => Source;
  fetch?: typeof fetch;
  retry?: RetryInput;
}

export interface RunOpts {
  dryRun?: boolean;
  // serve (P5.1 D3): a job lock that `orbit run` holds skips the tick. Nothing ran, so there is no summary line.
  onLocked?: 'fail' | 'skip';
}

// ---- run counters and the summary line (P3.1 D1) ---------------------------

// The counters are defined once; `parse({})` gives a zeroed run.
const counts = z.object({
  rows_read: z.number().int().nonnegative().default(0),
  rows_sent: z.number().int().nonnegative().default(0),
  rows_key_exists: z.number().int().nonnegative().default(0),
  rows_rejected: z.number().int().nonnegative().default(0),
  retries: z.number().int().nonnegative().default(0),
});
type Counts = z.infer<typeof counts>;

// One per job, always the last line of that job. `reason` names the failing part (P1.1 D5), or `rejects`.
const summary = counts.extend({
  event: z.literal('summary'),
  job: z.string(),
  run_id: z.uuid(),
  exit_code: z.number().int().min(0).max(3),
  reason: z.string().optional(),
  duration_ms: z.number().nonnegative(),
  lag_seconds: z.number().optional(),
});

const EXAMPLES = 5; // rejected rows a dry run shows
const DRY_RUN_NOTE = 'Cosmos may still reject rows (constraints, keys, server-side validation). This previews the mapping; it is not a write test.';

interface Run {
  id: string;
  started: number;
  counts: Counts;
  cursor: Json | null;
  lag_seconds?: number;
  stats?: () => Record<string, number>; // the source's own counters, once it is open (P4.1 D6)
}

// Failure log line: the same shape for every command. Returns the error so the caller can read its exit code.
const failed = (ctx: Ctx, job: Job, e: unknown, extra: Record<string, unknown> = {}): OrbitError => {
  const err = toOrbitError(e);
  ctx.log({ event: 'failed', job: job.name, where: err.where, error: err.message, ...err.details, ...extra });
  return err;
};

const client = (job: Job, ctx: Ctx, onRetry?: (n: RetryNotice) => void) =>
  cosmosClient(job.target, ctx.env, { fetch: ctx.fetch, retry: ctx.retry, onRetry });

// Tag anything the source throws, so the log says "source" and not "internal".
async function* fromSource(source: Source, cursor: Json | null, dryRun: boolean): AsyncGenerator<Batch> {
  try {
    yield* source.batches(cursor, { dryRun });
  } catch (e) {
    throw e instanceof OrbitError ? e : new OrbitError('source', e instanceof Error ? e.message : String(e), { cause: e });
  }
}

// The mapper's positions and the source's refs must agree. A mismatch is a bug, not bad data.
const refAt = (refs: string[], i: number | undefined): string => {
  const ref = i === undefined ? undefined : refs[i];
  if (ref === undefined) throw new OrbitError('internal', 'a source batch has fewer refs than rows');
  return ref;
};

type Sink = (d: Describe, items: Item[]) => Promise<Sent>;
interface Planned {
  rows: number;
  bytes: number;
  fields: string[];
}

// A dry run's sink: plans the requests a real run would send, and sends none (P3.1 D2).
const previewSink =
  (maxBytes: number, planned: Planned[]): Sink =>
  async (d, items) => {
    planned.splice(0);
    const plan = planRequests(d, items, maxBytes);
    for (const req of plan.requests) {
      planned.push({
        rows: req.length,
        bytes: Buffer.byteLength(JSON.stringify(req.map((i) => i.row))),
        fields: Object.keys(req[0]?.row ?? {}).sort(),
      });
    }
    return { sent: 0, key_exists: 0, rejected: plan.rejected };
  };

// Why the table cannot take this job's records, or null: replay-safe (P1.2 D1), then the source's own rule (P4.2).
const tableProblem = (source: Source, d: Describe): string | null => replayUnsafe(d) ?? source.tableProblem?.(d) ?? null;

const rejectsError = (job: Job, rejected: number, file?: string) =>
  new OrbitError('rejects', `${rejected} row(s) rejected (max_rejects_per_run: ${job.max_rejects_per_run})`, {
    details: { rejected, max_rejects_per_run: job.max_rejects_per_run, ...(file !== undefined && { rejects_file: file }) },
  });

// The one batch loop, shared by `run` and `run --dry-run` (P3.1 D2). Only the sink and the writes differ.
async function drain(job: Job, ctx: Ctx, run: Run, dry: boolean): Promise<void> {
  run.cursor = loadCursor(ctx.stateDir, job.name);
  const cosmos = client(job, ctx, (n) => {
    run.counts.retries++;
    ctx.log({ event: 'retry', job: job.name, run_id: run.id, ...n });
  });
  const source = ctx.openSource(job, ctx.env);
  run.stats = () => source.stats?.() ?? {};
  const described = await cosmos.describe();
  const unsafe = tableProblem(source, described);
  if (unsafe) throw new OrbitError('cosmos', unsafe);

  const mapper = rowMapper(described, { rename: job.mapping, typed: job.source.type === 's3' && readsStrings(job.source) });
  const rejects = rejectLog(ctx.stateDir, job.name, run.id);
  const planned: Planned[] = [];
  const sink: Sink = dry ? previewSink(job.target.max_body_bytes, planned) : (d, items) => cosmos.send(d, items);
  const overBudget = () => run.counts.rows_rejected > job.max_rejects_per_run;

  try {
    for await (const batch of fromSource(source, run.cursor, dry)) {
      run.counts.rows_read += batch.rows.length;
      if (batch.lag_seconds !== undefined) run.lag_seconds = batch.lag_seconds;

      const mapped = mapper.map(batch.rows);
      const items: Item[] = mapped.rows.map((row, k) => ({ row, source_ref: refAt(batch.refs, mapped.index[k]) }));
      const sent = await sink(described, items);
      const rejected: Reject[] = [
        ...mapped.rejected.map((r) => ({
          source_ref: refAt(batch.refs, r.batch_index),
          reason: r.reason,
          ...(r.field !== undefined && { hint: `column ${r.field}` }),
        })),
        ...sent.rejected,
      ];

      run.counts.rows_sent += sent.sent;
      run.counts.rows_key_exists += sent.key_exists;
      run.counts.rows_rejected += rejected.length;
      if (!dry) rejects.append(rejected); // recorded even when this batch is the one that stops the run

      if (dry) {
        ctx.log({
          event: 'dry_run',
          job: job.name,
          run_id: run.id,
          rows_read: batch.rows.length,
          rows_rejected: rejected.length,
          requests: planned,
          rejected: rejected.slice(0, EXAMPLES),
          note: DRY_RUN_NOTE,
        });
        break; // a dry run previews the first batch only
      }
      if (overBudget()) throw rejectsError(job, run.counts.rows_rejected, rejects.path);

      saveCursor(ctx.stateDir, job.name, batch.cursorAfter); // only after every request was acknowledged
      run.cursor = batch.cursorAfter;
      ctx.log({ event: 'batch', job: job.name, run_id: run.id, rows_read: batch.rows.length, rows_sent: sent.sent, rows_rejected: rejected.length });
    }
  } finally {
    const dropped = mapper.dropped();
    if (dropped.length) {
      ctx.log({ event: 'warning', job: job.name, message: 'source fields that are not table columns were dropped', fields: dropped });
    }
  }

  // A run that skipped any row still fails (P3.1 D3), so it is never silent. A preview fails only where a run would stop.
  const file = dry ? undefined : rejects.path;
  if (dry ? overBudget() : run.counts.rows_rejected > 0) throw rejectsError(job, run.counts.rows_rejected, file);
}

// Exactly one summary line per job, however the job ends. Returns the job's exit code.
export async function runJob(job: Job, ctx: Ctx, opts: RunOpts = {}): Promise<number> {
  const run: Run = { id: randomUUID(), started: performance.now(), counts: counts.parse({}), cursor: null };
  let err: OrbitError | undefined;
  try {
    await (opts.dryRun
      ? drain(job, ctx, run, true)
      : withLock(ctx.stateDir, job.name, () => drain(job, ctx, run, false)));
  } catch (e) {
    if (opts.onLocked === 'skip' && toOrbitError(e).where === 'locked') {
      ctx.log({ event: 'skipped', job: job.name, reason: 'locked' });
      return toOrbitError(e).exit;
    }
    err = failed(ctx, job, e, { run_id: run.id, cursor: run.cursor });
  }
  ctx.log({
    ...summary.parse({
      event: 'summary',
      job: job.name,
      run_id: run.id,
      exit_code: err?.exit ?? 0,
      ...(err && { reason: err.where }),
      ...run.counts,
      duration_ms: Math.round(performance.now() - run.started),
      ...(run.lag_seconds !== undefined && { lag_seconds: run.lag_seconds }),
    }),
    ...run.stats?.(), // requests, waited_ms and the connector's counters; zod's summary shape does not list them
  });
  return err?.exit ?? 0;
}

export async function checkJob(job: Job, ctx: Ctx): Promise<number> {
  try {
    const source = ctx.openSource(job, ctx.env);
    const sourceReason = (await source.check?.()) ?? null;
    const d = await client(job, ctx).describe();
    const reason = sourceReason ?? tableProblem(source, d);
    ctx.log({
      event: 'check',
      job: job.name,
      kind: d.kind,
      write_mode: d.write_mode,
      key: d.key,
      schema_revision: d.schema_revision,
      supported: reason === null,
      ...(reason && { reason }),
      ...source.estimate?.(), // P4.3 D4: the worst-case spend, when the source can name one
    });
    return reason ? 1 : 0;
  } catch (e) {
    return failed(ctx, job, e).exit;
  }
}

export async function resetJob(job: Job, ctx: Ctx): Promise<number> {
  try {
    await withLock(ctx.stateDir, job.name, () => resetState(ctx.stateDir, job.name));
    ctx.log({ event: 'reset', job: job.name });
    return 0;
  } catch (e) {
    return failed(ctx, job, e).exit;
  }
}
