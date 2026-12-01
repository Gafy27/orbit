import { z } from 'zod';
import type { Env, Job } from './config.ts';
import { OrbitError, safeJson } from './error.ts';
import type { Reject } from './rejects.ts';
import type { Item, Row } from './source.ts';

// ---- wire format (P1.2 D1, D4) ---------------------------------------------

// `columns` is required: without it every field would look unknown and be dropped (P2.3 D1). Its shape is "To verify" #7.
// Some Cosmos builds report `operations.upsert.allowed` and no `write_mode`. An allowed upsert is the same thing as
// `write_mode: upsert`, so that is what Orbit reads.
const describeSchema = z
  .looseObject({
    kind: z.enum(['operational', 'lake']),
    write_mode: z.enum(['upsert', 'append_only']).optional(),
    operations: z.looseObject({ upsert: z.looseObject({ allowed: z.boolean() }).optional() }).optional(),
    key: z.array(z.string()).default([]),
    columns: z.array(z.looseObject({ name: z.string(), type: z.string() })),
    schema_revision: z.number().int(),
    limits: z.looseObject({ max_body_rows: z.number().int().positive().optional() }).default({}),
  })
  .refine((d) => d.key.every((k) => d.columns.some((c) => c.name === k)), {
    message: 'every key column must be listed in columns',
    path: ['key'],
  })
  .transform((d, ctx) => {
    const write_mode = d.write_mode ?? (d.operations?.upsert?.allowed ? 'upsert' : undefined);
    if (write_mode === undefined) {
      ctx.addIssue({ code: 'custom', message: 'neither write_mode nor an allowed upsert operation', path: ['write_mode'] });
      return z.NEVER;
    }
    return { ...d, write_mode };
  });
export type Describe = z.infer<typeof describeSchema>;

const retryLevel = z.enum(['yes', 'with_care', 'not_as_sent', 'no']);
type RetryLevel = z.infer<typeof retryLevel>;
const RETRY_NOW: ReadonlySet<RetryLevel> = new Set(['yes', 'with_care']);

const errorBody = z.looseObject({
  code: z.string().optional(),
  message: z.string().optional(),
  hint: z.string().optional(),
  retryable: retryLevel.optional(),
  retry_after_ms: z.number().nonnegative().optional(),
});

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

// Retry budget and timing. Defaults live here, nowhere else; tests pass a faster policy.
export const retryPolicy = z.object({
  tries: z.number().int().positive().default(5),
  base_ms: z.number().nonnegative().default(500),
  cap_ms: z.number().nonnegative().default(30_000),
  timeout_ms: z.number().positive().default(60_000),
});
export type RetryInput = z.input<typeof retryPolicy>;

// P1.2 D1: only tables where re-sending a row is harmless. Returns why not, or null.
export function replayUnsafe(d: Describe): string | null {
  if (d.write_mode === 'upsert' || (d.kind === 'lake' && d.key.length > 0)) return null;
  return `table is not replay-safe (${d.kind}, ${d.write_mode}, key [${d.key.join(', ')}])`;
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

// Greedy, in order, within maxRows and maxBytes of the exact body that will be sent. A row that cannot fit even
// alone is returned in `rejected`, never cut (P4.2 D7; amends P1.2 D2, which failed the run on it).
export function pack(items: Item[], maxRows: number, maxBytes: number): { requests: Item[][]; rejected: Item[] } {
  const requests: Item[][] = [];
  const rejected: Item[] = [];
  let cur: Item[] = [];
  let bytes = 2; // the brackets of an empty array
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item.row));
    if (2 + size > maxBytes) {
      rejected.push(item);
      continue;
    }
    if (cur.length && (cur.length === maxRows || bytes + 1 + size > maxBytes)) {
      requests.push(cur);
      cur = [];
      bytes = 2;
    }
    bytes += (cur.length ? 1 : 0) + size;
    cur.push(item);
  }
  if (cur.length) requests.push(cur);
  return { requests, rejected };
}

// The requests a batch becomes, in the order they are sent, and the rows that cannot be sent at all.
// Dry runs (P3.1 D2) and real sends share it.
export function planRequests(
  d: Pick<Describe, 'key' | 'limits'>,
  items: Item[],
  maxBytes: number,
): { requests: Item[][]; rejected: Reject[] } {
  const maxRows = d.limits.max_body_rows ?? Infinity;
  const parts = groupByFields(dedupe(items, d.key)).map((g) => pack(g, maxRows, maxBytes));
  return {
    requests: parts.flatMap((p) => p.requests),
    rejected: parts.flatMap((p) => p.rejected.map((i) => ({ source_ref: i.source_ref, reason: 'row_too_large' }))),
  };
}

// ---- client -----------------------------------------------------------------

// What one batch did. `rejected` rows are refused by Cosmos, not sent; the runner decides what that costs (P3.1 D3).
export interface Sent {
  sent: number;
  key_exists: number;
  rejected: Reject[];
}

export interface RetryNotice {
  what: string;
  why: string;
  attempt: number;
  wait_ms: number;
}

export interface Cosmos {
  describe(): Promise<Describe>;
  send(d: Describe, items: Item[]): Promise<Sent>;
}

interface ClientOptions {
  fetch?: typeof fetch;
  retry?: RetryInput;
  onRetry?: (n: RetryNotice) => void;
}

type Again = { done: false; why: string; waitMs?: number };
type Refusal = { refused: true; status: number; code?: string; hint?: string; message: string };
type Step<T> = { done: true; value: T } | Again;
type Reply = { ok: boolean; status: number; text: string; retryAfterMs?: number; error?: string };

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
const DONE = { done: true as const, value: undefined };

// Retry-After is seconds or an HTTP date (RFC 9110).
export function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const seconds = Number(h);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export function cosmosClient(target: Job['target'], env: Env, opts: ClientOptions = {}): Cosmos {
  const fetchFn = opts.fetch ?? fetch;
  const policy = retryPolicy.parse(opts.retry ?? {});
  const token = target.token_env ? env[target.token_env] : undefined;
  const base = new URL(
    `/v1/orgs/${encodeURIComponent(target.org)}/tables/${encodeURIComponent(target.table)}`,
    target.base_url,
  ).href;
  const label = `${target.org}/${target.table}`;

  // P1.2 D3. Write headers come from the describe. Cosmos-Token is added by `exchange`, only when token_env is set.
  const PREFER = { upsert: 'resolution=merge-duplicates,return=minimal', append_only: 'return=minimal' } as const;
  const writeUrl = (d: Describe) =>
    d.write_mode === 'upsert' && d.key.length ? `${base}?on_conflict=${encodeURIComponent(d.key.join(','))}` : base;
  const writeHeaders = (d: Describe): Record<string, string> => ({
    'Content-Type': 'application/json',
    'Cosmos-Schema-Revision': String(d.schema_revision),
    Prefer: PREFER[d.write_mode],
  });

  // One HTTP exchange. A network error or timeout comes back as a Reply with ok=false.
  async function exchange(url: string, init: RequestInit): Promise<Reply> {
    try {
      const res = await fetchFn(url, {
        ...init,
        headers: { ...(token && { 'Cosmos-Token': token }), ...init.headers },
        signal: AbortSignal.timeout(policy.timeout_ms),
      });
      return {
        ok: res.ok,
        status: res.status,
        text: await res.text(),
        retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
      };
    } catch (e) {
      return { ok: false, status: 0, text: '', error: e instanceof Error ? e.message : String(e) };
    }
  }

  // Classifies a failed reply (P1.2 D4). Undefined when the reply is good; `Again` to retry; `Refusal` for rows
  // Cosmos will not take. stale_schema throws: the run must stop and re-describe (P1.2 D4).
  function failure(r: Reply): Again | Refusal | undefined {
    if (r.ok) return undefined;
    if (r.error !== undefined) return { done: false, why: `network: ${r.error}` };

    const body = errorBody.safeParse(safeJson(r.text)).data ?? {};
    if (body.code === 'stale_schema') {
      throw new OrbitError('cosmos', `${label}: stale_schema: ${body.message ?? ''}`, {
        details: { code: body.code, message: body.message, hint: body.hint },
      });
    }
    // With no usable body, 429 and 5xx are transient; anything else is refused.
    const level = body.retryable ?? (r.status === 429 || r.status >= 500 ? 'yes' : 'no');
    if (RETRY_NOW.has(level)) {
      return { done: false, why: `${r.status} ${body.code ?? level}`, waitMs: body.retry_after_ms ?? r.retryAfterMs };
    }
    return { refused: true, status: r.status, code: body.code, hint: body.hint, message: body.message ?? r.text.slice(0, 500) };
  }

  const refusedError = (r: Refusal) =>
    new OrbitError('cosmos', `${label} -> ${r.status}${r.code ? ` ${r.code}` : ''}: ${r.message}`, {
      details: { code: r.code, hint: r.hint },
    });

  // Runs one request until it is done or the budget is spent (P1.2 D4). Full jitter backoff.
  async function retrying<T>(what: string, step: () => Promise<Step<T>>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const s = await step();
      if (s.done) return s.value;
      if (attempt >= policy.tries) throw new OrbitError('cosmos', `${label} ${what}: gave up after ${attempt} tries (${s.why})`);
      const wait = s.waitMs ?? Math.random() * Math.min(policy.cap_ms, policy.base_ms * 2 ** (attempt - 1));
      opts.onRetry?.({ what, why: s.why, attempt, wait_ms: Math.round(wait) });
      await sleep(wait);
    }
  }

  // A 200 lake write lists one result per row. Rows Cosmos refuses for good become rejects; the rest are sent again or done.
  function lakeResults(items: Item[], text: string) {
    const parsed = lakeRows.safeParse(safeJson(text));
    if (!parsed.success) throw new OrbitError('cosmos', `${label}: lake response is not a per-row array`);
    const byIndex = new Map(parsed.data.map((r) => [r.index, r] as const));
    const out = { retry: [] as Item[], appended: 0, key_exists: 0, rejected: [] as Reject[] };
    items.forEach((item, i) => {
      const r = byIndex.get(i);
      if (r && DONE_STATUS.has(r.status)) {
        if (r.status === 'key_exists') out.key_exists++;
        else out.appended++;
        return;
      }
      if (r && (r.retryable === true || (typeof r.retryable === 'string' && RETRY_NOW.has(r.retryable)))) out.retry.push(item);
      else out.rejected.push({ source_ref: item.source_ref, reason: 'refused', cosmos_code: r?.status ?? 'no_result', hint: r?.hint });
    });
    return out;
  }

  // Sends one request. Refused rows come back as rejects; the caller decides (P3.1 D3).
  async function write(d: Describe, items: Item[]): Promise<Sent> {
    if (new Set(items.map((i) => fieldSet(i.row))).size > 1) throw new OrbitError('internal', 'a request must have one field set');
    const out: Sent = { sent: 0, key_exists: 0, rejected: [] };
    let pending = items;
    await retrying<void>('write', async () => {
      const reply = await exchange(writeUrl(d), { method: 'POST', headers: writeHeaders(d), body: JSON.stringify(pending.map((i) => i.row)) });
      const bad = failure(reply);
      if (bad && !('refused' in bad)) return bad;
      if (bad) {
        out.rejected.push(...pending.map((i) => ({ source_ref: i.source_ref, reason: 'refused', cosmos_code: bad.code, hint: bad.hint })));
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
    async describe() {
      const text = await retrying<string>('describe', async () => {
        const reply = await exchange(`${base}/describe`, { method: 'GET' });
        const bad = failure(reply);
        if (bad === undefined) return { done: true, value: reply.text };
        if ('refused' in bad) throw refusedError(bad);
        return bad;
      });
      const parsed = describeSchema.safeParse(safeJson(text));
      if (!parsed.success) throw new OrbitError('cosmos', `bad /describe response:\n${z.prettifyError(parsed.error)}`);
      return parsed.data;
    },

    // Every request is planned before the first is sent, so an oversize row is known, and rejected, before any POST.
    async send(d, items) {
      const plan = planRequests(d, items, target.max_body_bytes);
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
