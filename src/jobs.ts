import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveCatalog } from './contract.ts';
import type { Env, Job } from './config.ts';
import type { Destination, DestinationOpts, Plan, RetryNotice, Sent, Table } from './destination.ts';
import { OrbitError, toOrbitError } from './error.ts';
import { rowMapper } from './mapping.ts';
import { rejectLog, type Reject } from './rejects.ts';
import type { Batch, Json, Payload, Source, SourceOpts } from './source.ts';
import type { Where } from './error.ts';
import { loadCursor, resetState, saveCursor, withLock } from './state.ts';

export type Log = (event: Record<string, unknown>) => void;

// Where a run keeps what it resumes from: the cursor, the rejects and the exclusion of a second run of the same job (P8.1 D4).
// The file implementation is `fileState`; the worker supplies one backed by Postgres and its lease (P8.6 D2).
export interface RunState {
  load(): Promise<Json | null>;
  // Called after the destination acknowledged a batch. Throws when the run no longer holds the job.
  save(cursor: Json): Promise<void>;
  rejects(runId: string): { path?: string; append(rows: Reject[]): void | Promise<void> };
  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

export const fileState = (stateDir: string, job: string): RunState => ({
  load: async () => loadCursor(stateDir, job),
  save: async (cursor) => saveCursor(stateDir, job, cursor),
  rejects: (runId) => rejectLog(stateDir, job, runId),
  exclusive: (work) => withLock(stateDir, job, work),
});

export interface Ctx {
  env: Env;
  log: Log;
  stateDir: string;
  openSource: (job: Job, env: Env, opts: SourceOpts) => Source;
  // The source seams (P6.6): where grants are kept and which credentials the config names. Absent: none are named.
  sourceOpts?: SourceOpts;
  openDestination: (job: Job, env: Env, opts: DestinationOpts) => Destination;
  fetch?: typeof fetch;
  retry?: DestinationOpts['retry'];
  state?: RunState; // absent: the files in stateDir
  stop?: AbortSignal; // a stop was asked (P5.2 D3, P8.6 D6): the run ends before its next batch
}

export interface RunOpts {
  dryRun?: boolean;
  // serve (P5.1 D3): a job lock that `orbit run` holds skips the tick. Nothing ran, so there is no summary line.
  onLocked?: 'fail' | 'skip';
  runId?: string; // the run row the worker already wrote when it claimed the job (P8.6 D1)
}

// What a run ended with: its exit code, the failure's class when it failed, and the summary line the run logged.
export interface RunResult {
  exit: number;
  reason?: Where;
  summary: Record<string, unknown>;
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

// The destination a job names, opened with the run's seams. `onRetry` feeds the run's retry counter. The one collection a
// run takes may name its own target (P7.2 D4): a Cosmos table or a Rift prefix.
const destination = (job: Job, ctx: Ctx, onRetry?: (n: RetryNotice) => void): Destination =>
  ctx.openDestination(job, ctx.env, { fetch: ctx.fetch, retry: ctx.retry, onRetry, collection_target: job.collections?.[0]?.target });

// The source a job names, opened with the run's seams.
const sourceOf = (job: Job, ctx: Ctx): Source =>
  ctx.openSource(job, ctx.env, ctx.sourceOpts ?? { stateDir: ctx.stateDir, integrations: {} });

// Tag anything the source throws, so the log says "source" and not "internal".
async function* fromSource(source: Source, cursor: Json | null, dryRun: boolean, batchRows: number): AsyncGenerator<Batch> {
  try {
    yield* source.batches(cursor, { dryRun, batch_rows: batchRows });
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

// P7.2 D1, D4, D5. The job's configured catalog, resolved against the source's catalog and the destination's
// declaration. A problem is a configuration error (exit 2): the job names a pairing that cannot work, whatever the data
// holds. A run takes one collection until multi-collection runs are built; the check says so.
const resolveJob = (job: Job, source: Source, t: Table) => {
  const resolved = resolveCatalog(job.collections, source.catalog(), t.declaration);
  const problems = [...resolved.problems];
  if ((job.collections?.length ?? 0) > 1) problems.push('a run takes one collection for now; list one collection per job');
  return { ...resolved, problems };
};

const rejectsError = (job: Job, rejected: number, file?: string) =>
  new OrbitError('rejects', `${rejected} row(s) rejected (max_rejects_per_run: ${job.max_rejects_per_run})`, {
    details: { rejected, max_rejects_per_run: job.max_rejects_per_run, ...(file !== undefined && { rejects_file: file }) },
  });

// What a dry run shows of one request it would send (P3.1 D2): rows or file changes, body bytes, and the fields it carries.
const bodyOf = (p: Payload): Record<string, unknown> => ('row' in p ? p.row : p.change);
const previewRequest = (req: Payload[]) => ({
  rows: req.length,
  bytes: Buffer.byteLength(JSON.stringify(req.map(bodyOf))),
  fields: Object.keys(req[0] ? bodyOf(req[0]) : {}).sort(),
});
// The connector's own detail for request i (P7.4 D3) is added after the core's, so it can state the exact bytes.
const previewOf = (plan: Plan) => plan.requests.map((req, i) => ({ ...previewRequest(req), ...plan.details?.[i] }));

// The one batch loop, shared by `run` and `run --dry-run` (P3.1 D2). Only the send and the writes differ.
async function drain(job: Job, ctx: Ctx, run: Run, dry: boolean, state: RunState): Promise<void> {
  run.cursor = await state.load();
  const dest = destination(job, ctx, (n) => {
    run.counts.retries++;
    ctx.log({ event: 'retry', job: job.name, run_id: run.id, ...n });
  });
  const source = sourceOf(job, ctx);
  run.stats = () => source.stats?.() ?? {};
  const table = await dest.describe();
  const contract = resolveJob(job, source, table);
  for (const message of contract.warnings) ctx.log({ event: 'warning', job: job.name, message });
  if (contract.problems.length) throw new OrbitError('config', contract.problems.join('; '));
  const [collection] = contract.collections; // a run takes one collection (resolveJob enforces it)
  if (!collection) throw new OrbitError('internal', 'no collection resolved for this run');
  const unsafe = source.tableProblem?.(table);
  if (unsafe) throw new OrbitError('destination', unsafe);

  const mapper = rowMapper(table, { rename: job.mapping, typed: source.valuesAreStrings ?? false });
  const rejects = state.rejects(run.id);
  const overBudget = () => run.counts.rows_rejected > job.max_rejects_per_run;

  try {
    for await (const batch of fromSource(source, run.cursor, dry, table.max_batch.rows)) {
      if (ctx.stop?.aborted) throw new OrbitError('stopped', 'a stop was asked: the run ends before this batch');
      run.counts.rows_read += batch.rows.length + (batch.files?.length ?? 0);
      if (batch.lag_seconds !== undefined) run.lag_seconds = batch.lag_seconds;

      // A file batch (P6.1 D5) has no rows to map: its changes go to the sink as they are.
      const mapped = mapper.map(batch.files === undefined ? batch.rows : []);
      const items: Payload[] = batch.files ?? mapped.rows.map((row, k) => ({ row, source_ref: refAt(batch.refs, mapped.index[k]) }));
      const fromSourceRejects = batch.rejected ?? [];
      // A dry run plans the requests and sends none (P3.1 D2); a real run sends them and reads what was acknowledged.
      const plan = dry ? dest.plan(table, items, collection.destination_sync_mode) : undefined;
      const sent: Sent = plan
        ? { sent: 0, key_exists: 0, rejected: plan.rejected }
        : await dest.send(table, items, {
            sync_mode: collection.destination_sync_mode,
            cursor_after: batch.cursorAfter,
            // The rows this batch may still reject before the run fails (P3.1 D3): the cap less what is already rejected.
            reject_room: job.max_rejects_per_run - run.counts.rows_rejected - mapped.rejected.length - fromSourceRejects.length,
          });
      const rejected: Reject[] = [
        ...mapped.rejected.map((r) => ({
          source_ref: refAt(batch.refs, r.batch_index),
          reason: r.reason,
          ...(r.field !== undefined && { hint: `column ${r.field}` }),
        })),
        ...fromSourceRejects,
        ...sent.rejected,
      ];

      run.counts.rows_sent += sent.sent;
      run.counts.rows_key_exists += sent.key_exists;
      run.counts.rows_rejected += rejected.length;
      if (!dry) await rejects.append(rejected); // recorded even when this batch is the one that stops the run

      if (plan) {
        ctx.log({
          event: 'dry_run',
          job: job.name,
          run_id: run.id,
          rows_read: batch.rows.length,
          rows_rejected: rejected.length,
          requests: previewOf(plan),
          rejected: rejected.slice(0, EXAMPLES),
          note: dest.note,
        });
        break; // a dry run previews the first batch only
      }
      if (overBudget()) throw rejectsError(job, run.counts.rows_rejected, rejects.path);

      await state.save(batch.cursorAfter); // only after every request was acknowledged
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

// Exactly one summary line per job, however the job ends. Returns what the run ended with.
export async function runJob(job: Job, ctx: Ctx, opts: RunOpts = {}): Promise<RunResult> {
  const run: Run = { id: opts.runId ?? randomUUID(), started: performance.now(), counts: counts.parse({}), cursor: null };
  const state = ctx.state ?? fileState(ctx.stateDir, job.name);
  let err: OrbitError | undefined;
  try {
    await (opts.dryRun ? drain(job, ctx, run, true, state) : state.exclusive(() => drain(job, ctx, run, false, state)));
  } catch (e) {
    if (opts.onLocked === 'skip' && toOrbitError(e).where === 'locked') {
      ctx.log({ event: 'skipped', job: job.name, reason: 'locked' });
      return { exit: toOrbitError(e).exit, summary: {} };
    }
    err = failed(ctx, job, e, { run_id: run.id, cursor: run.cursor });
  }
  const line = {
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
  };
  ctx.log(line);
  return { exit: err?.exit ?? 0, reason: err?.where, summary: line };
}

export async function checkJob(job: Job, ctx: Ctx): Promise<number> {
  try {
    const source = sourceOf(job, ctx);
    const sourceReason = (await source.check?.()) ?? null;
    const dest = destination(job, ctx);
    const t = await dest.describe();
    // The contract problems come first: they are configuration errors (exit 2); the others exit 1.
    const contract = resolveJob(job, source, t);
    const reason = contract.problems.length ? contract.problems.join('; ') : (sourceReason ?? source.tableProblem?.(t) ?? null);
    for (const message of contract.warnings) ctx.log({ event: 'warning', job: job.name, message });
    ctx.log({
      event: 'check',
      job: job.name,
      key: t.key,
      ...dest.summary(t),
      declaration: t.declaration, // P7.2 D3: what the destination accepts and offers, printed for the operator
      max_batch: t.max_batch,
      collections: contract.collections, // P7.2 D4: the configured catalog as it will run
      supported: reason === null,
      ...(reason && { reason }),
      ...source.estimate?.(), // P4.3 D4: the worst-case spend, when the source can name one
    });
    return contract.problems.length ? 2 : reason ? 1 : 0;
  } catch (e) {
    return failed(ctx, job, e).exit;
  }
}

// P7.2 D1: `orbit discover` prints the collections the source offers. It reads the job's own configuration only; it
// writes nothing, moves no checkpoint and sends no request to the source.
export async function discoverJob(job: Job, ctx: Ctx): Promise<number> {
  try {
    const source = sourceOf(job, ctx);
    ctx.log({ event: 'catalog', job: job.name, collections: source.catalog() });
    return 0;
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
