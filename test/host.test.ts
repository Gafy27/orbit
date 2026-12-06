import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { browserCookie, connectTokenBody, hookFor, signature, syncBody, tenantBody } from '../src/host.ts';

// P8.5: the rules that need no database. The end-to-end flow is in host_pg.test.ts.

const acct = 'acct_abc-123';

describe('the connect token request (P8.5 D1)', () => {
  it('takes an owner, an integration name and a return address', () => {
    const ok = connectTokenBody.parse({ owner: 'user_7', integration: 'google', redirect_to: 'https://app.example/after' });
    assert.equal(ok.owner, 'user_7');
  });

  it('refuses an unknown field, an empty owner, and a return address that is not https or loopback', () => {
    assert.equal(connectTokenBody.safeParse({ owner: 'u', integration: 'google', redirect_to: 'https://a.example', extra: 1 }).success, false);
    assert.equal(connectTokenBody.safeParse({ owner: '', integration: 'google', redirect_to: 'https://a.example' }).success, false);
    assert.equal(connectTokenBody.safeParse({ owner: 'u', integration: 'google', redirect_to: 'http://a.example' }).success, false);
    assert.equal(connectTokenBody.safeParse({ owner: 'u', integration: 'google', redirect_to: 'http://127.0.0.1:3000/x' }).success, true);
  });

  it('is private to the member unless the host asks for the tenant (P8.7 D2, D4)', () => {
    const base = { owner: 'ben', integration: 'google', redirect_to: 'https://app.example/after' };
    assert.equal(connectTokenBody.parse(base).visibility, 'member');
    assert.equal(connectTokenBody.parse({ ...base, visibility: 'tenant' }).visibility, 'tenant');
    assert.equal(connectTokenBody.safeParse({ ...base, visibility: 'everyone' }).success, false);
  });

  it('never names the tenant\'s shared owner as a member (P8.7 D1)', () => {
    assert.equal(connectTokenBody.safeParse({ owner: 'tenant', integration: 'google', redirect_to: 'https://app.example/after' }).success, false);
    assert.equal(syncBody.safeParse({ owner: 'tenant', account: acct, source: { type: 'gdrive' }, destination: 'w', schedule: { interval: '1h' } }).success, false);
  });
});

describe('the sync request (P8.5 D3)', () => {
  const base = { owner: 'user_7', account: acct, source: { type: 'gdrive', folder_id: 'root' }, destination: 'warehouse' };

  it('takes a schedule as an interval or as a cron expression, and not both', () => {
    assert.equal(syncBody.safeParse({ ...base, schedule: { interval: '1h' } }).success, true);
    assert.equal(syncBody.safeParse({ ...base, schedule: { cron: '0 * * * *' } }).success, true);
    assert.equal(syncBody.safeParse({ ...base, schedule: { interval: '1h', cron: '0 * * * *' } }).success, false);
  });

  it('names the account once, at the top, and never inside the source', () => {
    assert.equal(syncBody.safeParse({ ...base, source: { type: 'gdrive', folder_id: 'root', account: acct }, schedule: { interval: '1h' } }).success, false);
  });

  it('needs a source type, an account id of the right shape, and a destination name', () => {
    assert.equal(syncBody.safeParse({ ...base, source: {}, schedule: { interval: '1h' } }).success, false);
    assert.equal(syncBody.safeParse({ ...base, account: 'local:google', schedule: { interval: '1h' } }).success, false);
    assert.equal(syncBody.safeParse({ ...base, destination: 'bad name', schedule: { interval: '1h' } }).success, false);
  });
});

describe('the tenant settings (P8.5 D1, D5)', () => {
  it('stores return origins, not full addresses', () => {
    const t = tenantBody.parse({ allowed_redirects: ['https://app.example/some/path?x=1'], webhook_url: null, webhook_secret: null });
    assert.deepEqual(t.allowed_redirects, ['https://app.example']);
  });

  it('sets the webhook address and its secret name together, or neither', () => {
    assert.equal(tenantBody.safeParse({ webhook_url: 'https://hooks.example/o', webhook_secret: null }).success, false);
    assert.equal(tenantBody.safeParse({ webhook_url: null, webhook_secret: 'hook' }).success, false);
    assert.equal(tenantBody.safeParse({ webhook_url: 'https://hooks.example/o', webhook_secret: 'hook' }).success, true);
  });
});

describe('the webhook payloads (P8.5 D5)', () => {
  it('carry ids and statuses only: a field the event does not name is refused', () => {
    assert.throws(() => hookFor('account.deleted', { account: acct, owner: 'user_7', integration: 'google', refresh_token: 'rt-secret' } as never));
    assert.deepEqual(hookFor('account.deleted', { account: acct, owner: 'user_7', integration: 'google' }).payload, {
      account: acct,
      owner: 'user_7',
      integration: 'google',
    });
  });

  it('checks an event against its own shape, and an account id against its format', () => {
    assert.throws(() => hookFor('sync.failed', { sync: 'sync_1', run: 'not-a-uuid', status: 'failed' }));
  });
});

describe('the signature (P8.5 D5)', () => {
  it('is HMAC-SHA256 over "t.body", in the t= and v1= shape the host checks', () => {
    const body = '{"id":"x"}';
    const expected = createHmac('sha256', 'whsec').update(`1700000000.${body}`).digest('hex');
    assert.equal(signature('whsec', 1700000000, body), `t=1700000000,v1=${expected}`);
  });
});

describe('the browser cookie (P8.5 D2)', () => {
  it('is read from the header by name, among others', () => {
    assert.equal(browserCookie('a=1; orbit_connect=abc_DEF-9; b=2'), 'abc_DEF-9');
    assert.equal(browserCookie('a=1'), undefined);
    assert.equal(browserCookie(undefined), undefined);
  });
});

describe('zod is the one validator for the host wire', () => {
  it('a schema rejects a value of the wrong type at the position it names', () => {
    const r = connectTokenBody.safeParse({ owner: 7, integration: 'google', redirect_to: 'https://a.example' });
    assert.equal(r.success, false);
    if (!r.success) assert.ok(r.error instanceof z.ZodError);
  });
});
