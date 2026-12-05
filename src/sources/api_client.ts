import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { parseRetryAfter } from '../http.ts';
import { apiError, type Answer, type Connector, type FailureClass, type Request } from '../connector.ts';
import { safeJson } from '../error.ts';
import type { Credential } from '../auth.ts';

// D3. The client computes every wait; no connector sets one. Defaults live here; tests pass a faster policy.
export const retryPolicy = z.object({
  tries: z.number().int().positive().default(5), // attempts on a repeatable request that fails with 5xx or the network
  base_ms: z.number().nonnegative().default(1_000),
  cap_ms: z.number().nonnegative().default(30_000),
  pause_cap_ms: z.number().nonnegative().default(600_000), // total pause on one request before `rate_limited`
  jitter_ms: z.number().nonnegative().default(1_000), // added to every Retry-After pause
  timeout_ms: z.number().positive().default(60_000),
});
export type RetryInput = z.input<typeof retryPolicy>;

const PAUSE_STATUSES: ReadonlySet<number> = new Set([429, 529]);
// D3: these fail at once. The connector's own `classify` wins; anything else non-2xx is `bad_response`.
const CLASS_BY_STATUS: Record<number, FailureClass> = { 401: 'auth', 402: 'quota', 403: 'forbidden', 404: 'forbidden' };

export interface ClientOpts {
  fetch?: typeof fetch;
  retry?: RetryInput;
  sleep?: (ms: number) => Promise<unknown>; // a seam: tests pass a fake clock
  random?: () => number;
  now?: () => number;
}

// A fixed bearer token from an environment variable (`token_env`). It cannot be renewed, so a 401 is final.
export function staticCredential(token: string): Credential {
  return {
    async headers() {
      return { Authorization: `Bearer ${token}` };
    },
    async recover() {
      return false;
    },
  };
}

export interface ApiClient {
  send(req: Request): Promise<Answer>;
  pause(ms: number): Promise<void>;
  stats: { requests: number; waited_ms: number };
}

// One client per run. It sends one request at a time, so the pacing gap is also the only ordering (D3).
export function apiClient(
  connector: Pick<Connector, 'pace_ms' | 'headers' | 'classify'>,
  cred: Credential,
  opts: ClientOpts = {},
): ApiClient {
  const policy = retryPolicy.parse(opts.retry ?? {});
  const fetchFn = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => delay(ms));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const stats = { requests: 0, waited_ms: 0 };
  let lastSent = -Infinity;

  const pause = async (ms: number): Promise<void> => {
    if (ms <= 0) return;
    stats.waited_ms += Math.round(ms);
    await sleep(ms);
  };
  // Full jitter: a random point under the exponential step, never past the cap.
  const backoff = (attempt: number) => random() * Math.min(policy.cap_ms, policy.base_ms * 2 ** (attempt - 1));
  const gap = async () => {
    await pause(lastSent + connector.pace_ms - now());
    lastSent = now();
  };

  // One HTTP exchange. A network error or timeout comes back with no answer. Nothing from the URL's query or the
  // headers is kept: the token only ever reaches the Authorization header.
  async function exchange(req: Request, auth: Record<string, string>): Promise<{ answer?: Answer; retryAfter?: number }> {
    try {
      const res = await fetchFn(req.url, {
        method: req.method,
        headers: {
          ...connector.headers,
          Accept: 'application/json',
          ...(req.body !== undefined && { 'Content-Type': 'application/json' }),
          ...auth,
        },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(policy.timeout_ms),
      });
      const text = await res.text();
      return { answer: { status: res.status, body: safeJson(text) }, retryAfter: parseRetryAfter(res.headers.get('retry-after')) };
    } catch {
      return {}; // the error text can carry the URL, so it is dropped, not logged
    }
  }

  async function send(req: Request): Promise<Answer> {
    const label = `${req.method} ${new URL(req.url).pathname}`; // the path only, never the query string (D3)
    let failures = 0; // 5xx and network attempts that count toward `tries`
    let pauses = 0; // 429 and 529 answers without Retry-After, for the back-off
    let paused = 0; // total pause on this request, against the cap
    let renewed = false; // P6.6 D5: a 401 renews the grant's token once, then the request goes again
    for (;;) {
      await gap();
      stats.requests++;
      const auth = await cred.headers();
      const r = await exchange(req, auth);
      if (r.answer?.status === 401 && !renewed) {
        renewed = true;
        if (await cred.recover(auth)) continue; // the token was renewed: send the request again
      }

      // 429 and 529 come first: 529 is a 5xx, but its answer says the request was not taken, so it is a pause (D3).
      if (r.answer && PAUSE_STATUSES.has(r.answer.status)) {
        // P4.4 D5: a 429 the connector refuses (a plan that does not allow the request) is not a pause: it fails now.
        const refused = connector.classify?.(r.answer);
        if (refused) throw apiError(refused, `${label} -> ${r.answer.status}`);
        // Retry-After says when; without it the client backs off. Either way no try is used (D3).
        const ms = r.retryAfter !== undefined ? r.retryAfter + random() * policy.jitter_ms : backoff(++pauses);
        paused += ms;
        if (paused > policy.pause_cap_ms) throw apiError('rate_limited', `${label} -> ${r.answer.status}; paused past ${policy.pause_cap_ms} ms`);
        await pause(ms);
        continue;
      }

      // 408 is a timeout: it is repeated like a 5xx (P4.3 D9).
      if (r.answer === undefined || r.answer.status >= 500 || r.answer.status === 408) {
        const what = r.answer ? `${r.answer.status}` : 'network error';
        // A request that may have taken effect is never sent again on a failure (L2).
        if (!req.repeatable) throw apiError('outcome_unknown', `${label} -> ${what}; the request is not safe to repeat`);
        if (++failures >= policy.tries) throw apiError('upstream', `${label} -> ${what}; gave up after ${failures} tries`);
        await pause(backoff(failures));
        continue;
      }

      // A status the connector asked to read (P4.3 D9, a job that is gone) is an answer, not a failure.
      const { status } = r.answer;
      if ((status >= 200 && status < 300) || req.answers?.includes(status)) return r.answer;
      throw apiError(connector.classify?.(r.answer) ?? CLASS_BY_STATUS[status] ?? 'bad_response', `${label} -> ${status}`);
    }
  }

  return { send, pause, stats };
}
