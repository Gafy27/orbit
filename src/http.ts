import { z } from 'zod';
import { OrbitError, safeJson } from './error.ts';

// Shared by every HTTP connector: the destinations (Cosmos, Rift) and the API client. One exchange, one retry loop, one
// reading of a failed reply. Nothing here names a product; a connector supplies its label and its own wire rules.

// Retry-After is seconds or an HTTP date (RFC 9110, section 10.2.3).
export function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const seconds = Number(h);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

// P7.7 D2. The retry budget: how many tries, how long the back-off may grow, and the most time all retries may wait in
// total (Retry-After included). Defaults live here, nowhere else. A connector takes these under its own `retry` setting;
// tests pass a faster policy.
export const retryPolicy = z.object({
  tries: z.number().int().positive().default(5),
  base_ms: z.number().nonnegative().default(500),
  cap_ms: z.number().nonnegative().default(30_000),
  max_elapsed_ms: z.number().nonnegative().default(120_000),
  timeout_ms: z.number().positive().default(60_000),
});

// P7.7 D2. Which non-success statuses are transient. A status in `status` is retried; so is any 5xx while `server_errors`
// is on. Every other status is permanent for its request (P7.7 D3), unless the error body says `retryable` (see errorBody).
export const retryRules = z.object({
  status: z.array(z.number().int().min(400).max(599)).default([408, 429]),
  server_errors: z.boolean().default(true),
});

// A connector's error body says whether a retry helps. Undefined means the status decides (see `classify`).
export const retryLevel = z.enum(['yes', 'with_care', 'not_as_sent', 'no']);
export type RetryLevel = z.infer<typeof retryLevel>;
// The levels that mean "send it again now". The other two mean the request must change or not be sent again.
export const retryNow = (level: RetryLevel): boolean => level === 'yes' || level === 'with_care';

export const errorBody = z.looseObject({
  code: z.string().optional(),
  message: z.string().optional(),
  hint: z.string().optional(),
  retryable: retryLevel.optional(),
  retry_after_ms: z.number().nonnegative().optional(),
});

export type Reply = { ok: boolean; status: number; text: string; retryAfterMs?: number; error?: string };
export type Again = { done: false; why: string; waitMs?: number };
export type Refusal = { refused: true; status: number; code?: string; hint?: string; message: string };
export type Step<T> = { done: true; value: T } | Again;
export const DONE = { done: true as const, value: undefined };

// Printed to the run's log when a request is retried (P1.2 D4).
export interface RetryNotice {
  what: string;
  why: string;
  attempt: number;
  wait_ms: number;
}

export interface HttpOpts {
  label: string; // names the target in every error, such as `org/table` or `space@branch`
  fetch?: typeof fetch;
  retry?: unknown; // the budget (retryPolicy)
  rules?: unknown; // which statuses are transient (retryRules)
  onRetry?: (n: RetryNotice) => void;
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

export function httpClient(opts: HttpOpts) {
  const fetchFn = opts.fetch ?? fetch;
  const policy = retryPolicy.parse(opts.retry ?? {});
  const rules = retryRules.parse(opts.rules ?? {});
  const transient = (status: number): boolean =>
    rules.status.includes(status) || (rules.server_errors && status >= 500 && status <= 599);

  // One HTTP exchange. A network error or timeout comes back as a Reply with ok=false.
  async function exchange(url: string, init: RequestInit): Promise<Reply> {
    try {
      const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(policy.timeout_ms) });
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

  // Undefined when the reply is good; `Again` to retry; `Refusal` for an answer the connector must judge itself.
  // A network error is always transient. Otherwise the error body's `retryable` decides, and with none the status does.
  function classify(r: Reply): Again | Refusal | undefined {
    if (r.ok) return undefined;
    if (r.error !== undefined) return { done: false, why: `network: ${r.error}` };
    const body = errorBody.safeParse(safeJson(r.text)).data ?? {};
    const level = body.retryable ?? (transient(r.status) ? 'yes' : 'no');
    if (retryNow(level)) {
      return { done: false, why: `${r.status} ${body.code ?? level}`, waitMs: body.retry_after_ms ?? r.retryAfterMs };
    }
    return { refused: true, status: r.status, code: body.code, hint: body.hint, message: body.message ?? r.text.slice(0, 500) };
  }

  const refusedError = (r: Refusal, details: Record<string, unknown> = {}) =>
    new OrbitError('destination', `${opts.label} -> ${r.status}${r.code ? ` ${r.code}` : ''}: ${r.message}`, {
      details: { code: r.code, hint: r.hint, ...details },
    });

  // Runs one request until it is done or the budget is spent (P1.2 D4, P7.7 D2). Full jitter backoff unless the server said
  // when. A wait that would take the total past max_elapsed_ms is not slept: the budget is spent, and the run fails now.
  async function retrying<T>(what: string, step: () => Promise<Step<T>>): Promise<T> {
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      const s = await step();
      if (s.done) return s.value;
      const wait = s.waitMs ?? Math.random() * Math.min(policy.cap_ms, policy.base_ms * 2 ** (attempt - 1));
      if (attempt >= policy.tries || waited + wait > policy.max_elapsed_ms) {
        const spent = Math.round(waited);
        throw new OrbitError('destination', `${opts.label} ${what}: gave up after ${attempt} tries and ${spent} ms of waiting (${s.why})`);
      }
      waited += wait;
      opts.onRetry?.({ what, why: s.why, attempt, wait_ms: Math.round(wait) });
      await sleep(wait);
    }
  }

  return { exchange, classify, refusedError, retrying };
}

export type HttpClient = ReturnType<typeof httpClient>;
