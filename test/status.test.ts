import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { httpSettings } from '../src/destinations/http.ts';
import { httpClient, parseRetryAfter, retryPolicy, retryRules, type Reply } from '../src/http.ts';

// P7.7: the status rules, Retry-After and the retry budget. The defaults are read from the zod schemas, so a change to a
// default is one edit, and these tests say what each rule means rather than repeating the numbers.

const reply = (status: number, text = '', retryAfterMs?: number): Reply => ({
  ok: status >= 200 && status < 300,
  status,
  text,
  retryAfterMs,
});
const client = (rules?: unknown, retry?: unknown) => httpClient({ label: 'test', rules, retry });
// What the client says about a reply: retry it, refuse it, or it is fine.
type Verdict = ReturnType<ReturnType<typeof client>['classify']>;
const kind = (v: Verdict) => (v === undefined ? 'ok' : 'refused' in v ? 'refuse' : 'retry');

describe('the status rules (P7.7 D2)', () => {
  it('the defaults are 408 and 429 and every 5xx', () => {
    assert.deepEqual(retryRules.parse({}), { status: [408, 429], server_errors: true });
  });

  it('a transient status is retried; any other failure is refused at once, not retried', () => {
    const c = client();
    for (const status of [408, 429, 500, 503, 599]) assert.equal(kind(c.classify(reply(status))), 'retry', String(status));
    for (const status of [301, 302, 400, 401, 403, 404, 409, 422]) assert.equal(kind(c.classify(reply(status))), 'refuse', String(status));
  });

  it('the operator can list statuses: the list replaces the default, and server_errors can be turned off', () => {
    const listed = client({ status: [409] });
    assert.equal(kind(listed.classify(reply(409))), 'retry');
    assert.equal(kind(listed.classify(reply(429))), 'refuse');
    assert.equal(kind(client({ server_errors: false }).classify(reply(503))), 'refuse');
  });

  it('a 409 whose body says retryable is retried; a 503 whose body says no is refused', () => {
    const c = client();
    assert.equal(kind(c.classify(reply(409, JSON.stringify({ retryable: 'yes' })))), 'retry');
    assert.equal(kind(c.classify(reply(503, JSON.stringify({ retryable: 'no' })))), 'refuse');
  });

  it('a network error or timeout is retried', () => {
    assert.equal(kind(client().classify({ ok: false, status: 0, text: '', error: 'socket hang up' })), 'retry');
  });

  it('a retried reply carries its Retry-After wait', () => {
    const verdict = client().classify(reply(429, '', 2000));
    assert.ok(verdict !== undefined && 'waitMs' in verdict);
    assert.equal(verdict.waitMs, 2000);
  });
});

describe('Retry-After (P7.7 D2, RFC 9110 section 10.2.3)', () => {
  it('reads a delay in seconds, never negative', () => {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter('-5'), 0);
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(parseRetryAfter(''), undefined);
    assert.equal(parseRetryAfter('soon'), undefined);
  });

  it('reads an HTTP date as the time until it, and a date in the past as zero', () => {
    const later = parseRetryAfter(new Date(Date.now() + 5000).toUTCString());
    assert.ok(later !== undefined && later > 0 && later <= 5000, String(later));
    assert.equal(parseRetryAfter(new Date(Date.now() - 60_000).toUTCString()), 0);
  });
});

describe('the retry budget (P7.7 D2)', () => {
  it('the defaults: five tries, and at most two minutes of waiting in all', () => {
    const p = retryPolicy.parse({});
    assert.equal(p.tries, 5);
    assert.equal(p.max_elapsed_ms, 120_000);
  });

  it('gives up once the next wait would take the total past max_elapsed_ms, and sleeps no further', async () => {
    const c = client(undefined, { tries: 10, base_ms: 0, cap_ms: 0, max_elapsed_ms: 5 });
    // Waits of 2 ms: the third would make 6 ms, past the 5 ms budget, so the request fails on its third try.
    await assert.rejects(c.retrying('write', async () => ({ done: false, why: '429', waitMs: 2 })), /gave up after 3 tries and 4 ms/);
  });

  it('gives up after the try limit, reporting each retry to onRetry', async () => {
    const notes: number[] = [];
    const c = httpClient({ label: 'test', retry: { tries: 2, base_ms: 0, cap_ms: 0 }, onRetry: (n) => notes.push(n.attempt) });
    await assert.rejects(c.retrying('write', async () => ({ done: false, why: '503', waitMs: 0 })), /gave up after 2 tries/);
    assert.deepEqual(notes, [1]);
  });
});

describe('the destination settings for retry and success (P7.7 D1, D2)', () => {
  const base = { type: 'http', url: 'https://api.example.test/v1/orders' };

  it('absent, the success list and the retry budget take their defaults', () => {
    const s = httpSettings.parse(base);
    assert.deepEqual(s.success_status, [200, 201, 204]);
    assert.deepEqual(s.retry, { ...retryPolicy.parse({}), ...retryRules.parse({}) });
  });

  it('a retry status must be a 4xx or 5xx: a success code cannot be listed for retry', () => {
    assert.equal(httpSettings.safeParse({ ...base, retry: { status: [200] } }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, retry: { status: [600] } }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, retry: { status: [409] } }).success, true);
  });

  it('the budget must be positive, and an unknown key is refused', () => {
    assert.equal(httpSettings.safeParse({ ...base, retry: { tries: 0 } }).success, false);
    assert.equal(httpSettings.safeParse({ ...base, retry: { nope: 1 } }).success, false);
  });
});
