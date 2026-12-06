import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiClient, staticCredential } from '../src/sources/api_client.ts';
import { providerOf } from '../src/providers.ts';
import { httpClient } from '../src/http.ts';
import type { Credential } from '../src/auth.ts';
import type { Connector, Request } from '../src/connector.ts';

// The API client takes a credential. A 401 renews it once and sends the request again; a refused renewal is final.

const connector = { pace_ms: 0, headers: undefined, classify: undefined } as Pick<Connector, 'pace_ms' | 'headers' | 'classify'>;
const req: Request = { method: 'GET', url: 'https://api.example.test/v1/x', billable: false, repeatable: true };
const noSleep = { sleep: async () => {}, now: () => 0, random: () => 0 };

function replying(statuses: number[]) {
  const seen: string[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push((init.headers as Record<string, string>).Authorization ?? '');
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    return new Response('{}', { status });
  }) as typeof fetch;
  return { fetch: fetchFn, seen };
}

describe('api client credentials', () => {
  it('sends the credential header with every request', async () => {
    const f = replying([200]);
    const client = apiClient(connector, staticCredential('tok-1'), { fetch: f.fetch, ...noSleep });
    const answer = await client.send(req);
    assert.equal(answer.status, 200);
    assert.deepEqual(f.seen, ['Bearer tok-1']);
  });

  it('on a 401, renews the credential once and sends the request again', async () => {
    let token = 'old';
    let renewals = 0;
    const cred: Credential = {
      async headers() {
        return { Authorization: `Bearer ${token}` };
      },
      async recover() {
        renewals++;
        token = 'new';
        return true;
      },
    };
    const f = replying([401, 200]);
    const client = apiClient(connector, cred, { fetch: f.fetch, ...noSleep });
    const answer = await client.send(req);
    assert.equal(answer.status, 200);
    assert.equal(renewals, 1);
    assert.deepEqual(f.seen, ['Bearer old', 'Bearer new']);
  });

  it('a 401 that the renewal cannot fix is final and is not sent again', async () => {
    const f = replying([401]);
    const client = apiClient(connector, staticCredential('bad'), { fetch: f.fetch, ...noSleep });
    await assert.rejects(client.send(req), (e: unknown) => e instanceof Error);
    assert.equal(f.seen.length, 1);
  });
});

describe('google account lookup for a Sheets-only grant', () => {
  it('names the account from userinfo when no Drive or Gmail scope is granted', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ sub: '1234', email: 'me@example.com' }), { status: 200 });
    }) as typeof fetch;
    const http = httpClient({ label: 'test', fetch: fetchFn, retry: { base_ms: 1, cap_ms: 5 } });
    const subject = await providerOf('google').subject(http, { access_token: 't' } as never, [
      'https://www.googleapis.com/auth/spreadsheets.readonly',
      'openid',
      'https://www.googleapis.com/auth/userinfo.email',
    ]);
    assert.ok(urls.some((u) => u.includes('openidconnect.googleapis.com')), urls.join(' '));
    assert.deepEqual(subject, { ok: true, value: { id: '1234', label: 'me@example.com' } });
  });
});
