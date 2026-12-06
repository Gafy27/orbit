import { z } from 'zod';
import type { Env } from '../../config.ts';
import type { Destination, DestinationConnector, DestinationOpts, Plan, Sent, Table } from '../../destination.ts';
import type { DestinationDeclaration, DestinationSyncMode } from '../../contract.ts';
import { OrbitError, safeJson } from '../../error.ts';
import { DONE, httpClient, errorBody, retryLevel, retryNow, type Again, type Refusal, type Reply, type RetryLevel, type Step } from '../../http.ts';
import type { Reject } from '../../rejects.ts';
import type { Item, Row } from '../../source.ts';
import { envName, httpUrl, name } from '../../schema.ts';
import { pack } from '../../batch.ts';

// The Cosmos connector (P1.2, P7.3). Everything lake- and Cosmos-specific lives in this file: /describe, replay safety,
// Prefer, the schema revision, per-row lake status. The core sees only the Destination seam. The retry loop and the
// reading of a failed reply are the shared HTTP client (http.ts).

// ---- settings ----------------------------------------------------------------

export const cosmosSettings = z.strictObject({
  type: z.literal('cosmos'),
  base_url: httpUrl.refine((u) => !new URL(u).username && !new URL(u).password, 'no credentials in the URL; use token_env'),
  org: name,
  table: name, // a collection may name its own table instead (P7.2 D4)
  token_env: envName.optional(), // the variable holding the admin token, sent as Authorization: Bearer; the same `*_env` rule as every secret (P1.1 D3)
  // Byte cap on one POST body (P1.2 D2). Cosmos's own limit is 1 MB; 1,000,000 is safe for both spellings.
  max_body_bytes: z.number().int().positive().default(1_000_000),
});
export type CosmosSettings = z.output<typeof cosmosSettings>;

// ---- wire format (P1.2 D1, D4) -----------------------------------------------

// `columns` is required: without it every field would look unknown and be dropped (P2.3 D1). Its shape is "To verify" #7.
// Some Cosmos builds report `operations.upsert.allowed` and no `write_mode`. An allowed upsert is the same thing as
// `write_mode: upsert`, so that is what Orbit reads. A table that says neither is not an error here: it is described as
// append-only, and no sync mode is offered for it (P7.2 D7).
// P9.1 D4. Cosmos's product facts, read from this one schema; the defaults are the values Cosmos takes.
// 1000 records is Cosmos's own cap per Write (P1.2 D3); a /describe that names a lower one wins.
const limits = z.strictObject({ max_rows: z.number().int().positive().default(1000) }).parse({});
const describeSchema = z
  .looseObject({
    kind: z.enum(['operational', 'lake']),
    write_mode: z.enum(['upsert', 'append_only']).optional(),
    operations: z.looseObject({ upsert: z.looseObject({ allowed: z.boolean() }).optional() }).optional(),
    key: z.array(z.string()).default([]),
    columns: z.array(z.looseObject({ name: z.string(), type: z.string() })),
    schema_revision: z.number().int(),
    limits: z
      .looseObject({ max_body_rows: z.number().int().positive().default(limits.max_rows) })
      .prefault({}),
  })
  .refine((d) => d.key.every((k) => d.columns.some((c) => c.name === k)), {
    message: 'every key column must be listed in columns',
    path: ['key'],
  })
  .transform((d) => ({
    ...d,
    write_mode: d.write_mode ?? (d.operations?.upsert?.allowed ? 'upsert' : 'append_only'),
  }));
export type Describe = z.infer<typeof describeSchema>;

// A described table: what /describe says, plus what the core matches against (P7.2 D3).
export type Described = Describe & Pick<Table, 'declaration' | 'max_batch'>;

// A lake write is always 200 with one entry per row. Only these statuses are done.
const DONE_STATUS: ReadonlySet<string> = new Set(['appended', 'key_exists']);
const lakeRows = z.array(
  z.looseObject({
    index: z.number().int().nonnegative(),
    status: z.string(),
    retryable: z.union([z.boolean(), retryLevel]).default(false),
    hint: z.string().optional(),
  }),
);

// P7.2 D3, D7: a replay-safe table offers append_dedup. That is an upsert table, or a keyed lake whose repeated row
// answers `key_exists` (an idempotent write). A table that may duplicate offers no sync mode, so no job writes to it.
export function syncModesOf(d: Describe): DestinationSyncMode[] {
  return d.write_mode === 'upsert' || (d.kind === 'lake' && d.key.length > 0) ? ['append_dedup'] : [];
}

// ---- batch shaping (P1.2 D2): pure, so the rules read as data ---------------

const fieldSet = (row: Row): string => Object.keys(row).sort().join('\0');

// One row per key within a batch; the last one wins. Upsert arrays cannot hit one key twice.
export function dedupe(items: Item[], key: string[]): Item[] {
  if (key.length === 0) return items;
  const last = new Map<string, Item>();
  for (const item of items) last.set(JSON.stringify(key.map((k) => item.row[k])), item);
  return [...last.values()];
}

// Rows sharing one exact field set, order kept within each set. No null padding (P2.3 D3).
export function groupByFields(items: Item[]): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const sig = fieldSet(item.row);
    const group = groups.get(sig);
    if (group) group.push(item);
    else groups.set(sig, [item]);
  }
  return [...groups.values()];
}

// The requests a batch becomes, in the order they are sent, and the rows that cannot be sent at all. The caps are the
// table's advertised `max_batch` (P7.2 D4). Dry runs (P3.1 D2) and real sends share it.
export function planRequests(d: Pick<Table, 'key' | 'max_batch'>, items: Item[]): Omit<Plan, 'requests'> & { requests: Item[][] } {
  const { rows, bytes } = d.max_batch;
  const parts = groupByFields(dedupe(items, d.key)).map((g) => pack(g, rows, bytes));
  return {
    requests: parts.flatMap((p) => p.requests),
    rejected: parts.flatMap((p) => p.rejected.map((i) => ({ source_ref: i.source_ref, reason: 'row_too_large' }))),
  };
}

// ---- client -----------------------------------------------------------------

const lakeRetry = (r: { retryable: boolean | RetryLevel }) => r.retryable === true || (typeof r.retryable !== 'boolean' && retryNow(r.retryable));

export function openCosmos(settings: CosmosSettings, env: Env, opts: DestinationOpts = {}): Destination {
  // P7.2 D4: a collection may name its own table; the job's table is the default.
  const table = opts.collection_target ?? settings.table;
  const token = settings.token_env ? env[settings.token_env] : undefined;
  const base = new URL(
    `/v1/orgs/${encodeURIComponent(settings.org)}/tables/${encodeURIComponent(table)}`,
    settings.base_url,
  ).href;
  const label = `${settings.org}/${table}`;
  const http = httpClient({ label, fetch: opts.fetch, retry: opts.retry, onRetry: opts.onRetry });

  // P7.2 D3, D7: Cosmos accepts records and offers the sync modes its table allows. Max batch: the describe's row cap,
  // and the byte cap from the job's settings. Acknowledgement is Cosmos's own concern (P7.2 D6).
  const declarationOf = (d: Describe): DestinationDeclaration => ({ accepts: ['records'], sync_modes: syncModesOf(d) });
  const maxBatchOf = (d: Describe) => ({ rows: d.limits.max_body_rows, bytes: settings.max_body_bytes });

  // P1.2 D3. Write headers come from the describe. Authorization: Bearer is added only when token_env is set.
  const PREFER = { upsert: 'resolution=merge-duplicates,return=minimal', append_only: 'return=minimal' } as const;
  const writeUrl = (d: Described) =>
    d.write_mode === 'upsert' && d.key.length ? `${base}?on_conflict=${encodeURIComponent(d.key.join(','))}` : base;
  const writeHeaders = (d: Described): Record<string, string> => ({
    'Content-Type': 'application/json',
    'Cosmos-Schema-Revision': String(d.schema_revision),
    Prefer: PREFER[d.write_mode],
  });

  const exchange = (url: string, init: RequestInit) =>
    http.exchange(url, { ...init, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...init.headers } });

  // Classifies a failed reply (P1.2 D4). stale_schema throws: the run must stop and re-describe (P1.2 D4).
  function failure(r: Reply): Again | Refusal | undefined {
    if (r.ok) return undefined;
    const body = errorBody.safeParse(safeJson(r.text)).data;
    if (r.error === undefined && body?.code === 'stale_schema') {
      throw new OrbitError('destination', `${label}: stale_schema: ${body.message ?? ''}`, {
        details: { code: body.code, message: body.message, hint: body.hint },
      });
    }
    return http.classify(r);
  }

  // A 200 lake write lists one result per row. Rows Cosmos refuses for good become rejects; the rest are sent again or done.
  function lakeResults(items: Item[], text: string) {
    const parsed = lakeRows.safeParse(safeJson(text));
    if (!parsed.success) throw new OrbitError('destination', `${label}: lake response is not a per-row array`);
    const byIndex = new Map(parsed.data.map((r) => [r.index, r] as const));
    const out = { retry: [] as Item[], appended: 0, key_exists: 0, rejected: [] as Reject[] };
    items.forEach((item, i) => {
      const r = byIndex.get(i);
      if (r && DONE_STATUS.has(r.status)) {
        if (r.status === 'key_exists') out.key_exists++;
        else out.appended++;
        return;
      }
      if (r && lakeRetry(r)) out.retry.push(item);
      else out.rejected.push({ source_ref: item.source_ref, reason: 'refused', code: r?.status ?? 'no_result', hint: r?.hint });
    });
    return out;
  }

  // Sends one request. Refused rows come back as rejects; the caller decides (P3.1 D3).
  async function write(d: Described, items: Item[]): Promise<Sent> {
    if (new Set(items.map((i) => fieldSet(i.row))).size > 1) throw new OrbitError('internal', 'a request must have one field set');
    const out: Sent = { sent: 0, key_exists: 0, rejected: [] };
    let pending = items;
    await http.retrying<void>('write', async (): Promise<Step<void>> => {
      const reply = await exchange(writeUrl(d), { method: 'POST', headers: writeHeaders(d), body: JSON.stringify(pending.map((i) => i.row)) });
      const bad = failure(reply);
      if (bad && !('refused' in bad)) return bad;
      if (bad) {
        out.rejected.push(...pending.map((i) => ({ source_ref: i.source_ref, reason: 'refused', code: bad.code, hint: bad.hint })));
        pending = [];
        return DONE;
      }
      if (d.kind !== 'lake') {
        out.sent += pending.length;
        return DONE;
      }
      const lake = lakeResults(pending, reply.text);
      out.sent += lake.appended;
      out.key_exists += lake.key_exists;
      out.rejected.push(...lake.rejected);
      pending = lake.retry;
      return pending.length ? { done: false, why: `${pending.length} row(s) retryable` } : DONE;
    });
    return out;
  }

  return {
    note: 'Cosmos may still reject rows (constraints, keys, server-side validation). This previews the mapping; it is not a write test.',

    async describe(): Promise<Described> {
      const text = await http.retrying<string>('describe', async (): Promise<Step<string>> => {
        const reply = await exchange(`${base}/describe`, { method: 'GET' });
        const bad = failure(reply);
        if (bad === undefined) return { done: true, value: reply.text };
        if ('refused' in bad) throw http.refusedError(bad);
        return bad;
      });
      const parsed = describeSchema.safeParse(safeJson(text));
      if (!parsed.success) throw new OrbitError('destination', `bad /describe response:\n${z.prettifyError(parsed.error)}`);
      return { ...parsed.data, declaration: declarationOf(parsed.data), max_batch: maxBatchOf(parsed.data) };
    },

    summary(d: Described) {
      return { kind: d.kind, write_mode: d.write_mode, schema_revision: d.schema_revision };
    },

    plan(d: Described, items) {
      return planRequests(d, items as Item[]);
    },

    // Every request is planned before the first is sent, so an oversize row is known, and rejected, before any POST.
    async send(d: Described, items) {
      const plan = planRequests(d, items as Item[]);
      const total: Sent = { sent: 0, key_exists: 0, rejected: [...plan.rejected] };
      for (const req of plan.requests) {
        const r = await write(d, req);
        total.sent += r.sent;
        total.key_exists += r.key_exists;
        total.rejected.push(...r.rejected);
      }
      return total;
    },
  };
}

export const cosmosDestination: DestinationConnector<typeof cosmosSettings> = {
  settings: cosmosSettings,
  open: openCosmos,
};

export const adapter = { name: 'cosmos', destinations: { cosmos: cosmosDestination } };
