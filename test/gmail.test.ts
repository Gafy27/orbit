import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig, type Job } from '../src/config.ts';
import { OrbitError } from '../src/error.ts';
import { consent } from '../src/grant.ts';
import { httpClient } from '../src/http.ts';
import { integrationSchema, providerOf, type Integration } from '../src/providers.ts';
import { gmailSettings, gmailSource } from '../src/adapters/google/gmail.ts';
import type { Batch, Source } from '../src/source.ts';
import { openVault } from '../src/vault.ts';

// The gmail source (a mailbox as rows, full refresh): settings, the message rows, paging, the query, a refused token renewed once,
// a rate-limited read waited out, `check`, and a consent with only Gmail scopes, whose subject is the mailbox address.
// Gmail and Google's token endpoint are a fake. Nothing is sent anywhere.

const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const DRIVE = 'https://www.googleapis.com/auth/drive.readonly';
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const fastRetry = { base_ms: 0, cap_ms: 0 };
const env = { ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: randomBytes(32).toString('base64') }]), GID: 'client-id', GSEC: 'client-secret' };
const integrations: Record<string, Integration> = {
  mail: integrationSchema.parse({ provider: 'google', client_id_env: 'GID', client_secret_env: 'GSEC', scopes: [GMAIL] }),
};

// Two messages on two pages, and a third that is listed but gone when read.
const MESSAGES: Record<string, unknown> = {
  m1: {
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'Hello',
    internalDate: '1767225600000', // 2026-01-01T00:00:00Z
    sizeEstimate: 2048,
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Ana <ana@example.test>' },
        { name: 'To', value: 'me@example.test' },
        { name: 'Subject', value: 'Quarterly numbers' },
      ],
      parts: [
        {
          mimeType: 'multipart/alternative',
          filename: '',
          parts: [
            { mimeType: 'text/plain', filename: '', body: { size: 15, data: b64('Plain body line') } },
            { mimeType: 'text/html', filename: '', body: { size: 30, data: b64('<p>HTML <b>body</b></p>') } },
          ],
        },
        { mimeType: 'application/pdf', filename: 'numbers.pdf', body: { size: 10, attachmentId: 'att-1' } },
      ],
    },
  },
  m2: {
    id: 'm2',
    threadId: 't2',
    labelIds: ['SENT'],
    internalDate: '1767139200000', // 2025-12-31T00:00:00Z
    payload: {
      mimeType: 'text/html',
      headers: [{ name: 'subject', value: 'Only HTML' }], // the header name's case is not fixed
      body: { size: 60, data: b64('<html><style>p{color:red}</style><body><p>Tom &amp; Jerry &lt;3</p></body></html>') },
    },
  },
};
const PAGES: Record<string, { messages?: { id: string; threadId: string }[]; nextPageToken?: string }> = {
  '': { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }], nextPageToken: 'page-2' },
  'page-2': { messages: [{ id: 'm3', threadId: 't3' }] },
};

// The Gmail API, Drive's about, Google's token endpoint and the profile. `stale` refuses the token 'at-stale' once it is used.
function fakeGoogle(o: { stale?: boolean; rateLimitOnce?: string; profileStatus?: number } = {}) {
  const g = { lists: [] as URL[], gets: [] as string[], refreshes: 0, profile: 0, limited: false };
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return realFetch(url, init);
    if (url.hostname === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(String(init.body));
      if (form.get('grant_type') === 'refresh_token') g.refreshes++;
      return json({
        access_token: 'at-fresh',
        expires_in: 3600,
        scope: GMAIL,
        ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: 'rt-1' } : {}),
      });
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/about') {
      return json({ user: { emailAddress: 'me@example.test', permissionId: 'perm-1' } });
    }
    if (url.hostname !== 'gmail.googleapis.com') return json({ error: 'not_found' }, 404);
    const auth = (init.headers as Record<string, string> | undefined)?.Authorization ?? '';
    if (o.stale && auth === 'Bearer at-stale') return json({ error: { code: 401, message: 'Invalid Credentials' } }, 401);
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/profile') {
      g.profile++;
      return o.profileStatus === undefined
        ? json({ emailAddress: 'me@example.test' })
        : json({ error: { code: o.profileStatus, errors: [{ reason: 'insufficientPermissions' }] } }, o.profileStatus);
    }
    if (path === '/messages') {
      g.lists.push(url);
      return json(PAGES[url.searchParams.get('pageToken') ?? ''] ?? {});
    }
    const m = /^\/messages\/([^/]+)$/.exec(path);
    if (m) {
      const id = m[1] ?? '';
      g.gets.push(id);
      if (o.rateLimitOnce === id && !g.limited) {
        g.limited = true;
        return json({ error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } }, 403);
      }
      const msg = MESSAGES[id];
      return msg === undefined ? json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404) : json(msg);
    }
    return json({ error: { code: 404 } }, 404);
  }) as typeof globalThis.fetch;
  return { g, fetch };
}

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 'orbit-gmail-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// A hosted account the vault already holds, with the access token given.
function seed(stateDir: string, token: string): void {
  openVault(stateDir, env).write('acct_mail', 0, {
    integration: 'mail',
    provider: 'google',
    owner: 'org_1:user_1',
    subject: { id: 'me@example.test', label: 'me@example.test' },
    scopes: [GMAIL],
    refresh_token: 'rt-1',
    access: { token, expires_at: Date.now() + 3_600_000 },
    status: 'active',
    connected_at: 1,
    refreshed_at: 1,
  });
}

const job = { name: 'inbox' } as Job;
const collect = async (source: Source, run: { batch_rows?: number } = {}): Promise<Batch[]> => {
  const out: Batch[] = [];
  for await (const b of source.batches(null, run)) out.push(b);
  return out;
};
const open = (fake: ReturnType<typeof fakeGoogle>, stateDir: string, query?: string, account = 'acct_mail'): Source =>
  gmailSource(job, gmailSettings.parse({ type: 'gmail', account, ...(query === undefined ? {} : { query }) }), env, {
    stateDir,
    integrations,
    fetch: fake.fetch,
    retry: fastRetry,
  });

describe('the gmail setting (a mailbox or a search of it)', () => {
  it('takes an account and an optional query, and nothing else', () => {
    assert.equal(gmailSettings.safeParse({ type: 'gmail', account: 'local:mail' }).success, true);
    assert.equal(gmailSettings.safeParse({ type: 'gmail', account: 'acct_1', query: 'in:inbox -category:promotions' }).success, true);
    assert.equal(gmailSettings.safeParse({ type: 'gmail' }).success, false, 'the account is required');
    assert.equal(gmailSettings.safeParse({ type: 'gmail', account: 'local:mail', folder_id: 'x' }).success, false, 'unknown keys are errors');
  });
});

describe('the gmail source reads each message as one row (full refresh)', () => {
  it('reads every listed message, pages through the list, and skips one that is gone', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-ok');
    const fake = fakeGoogle();
    const source = open(fake, stateDir);
    const batches = await collect(source, { batch_rows: 1 });

    assert.deepEqual(
      batches.map((b) => b.refs),
      [['m1'], ['m2']],
      'one row per batch, and m3 (gone when read) carries nothing',
    );
    const [first, second] = batches.map((b) => b.rows[0]);
    assert.deepEqual(first, {
      id: 'm1',
      thread_id: 't1',
      date: '2026-01-01T00:00:00.000Z',
      from: 'Ana <ana@example.test>',
      to: 'me@example.test',
      cc: null,
      subject: 'Quarterly numbers',
      labels: 'INBOX,UNREAD',
      snippet: 'Hello',
      body_text: 'Plain body line', // text/plain is preferred over text/html
      attachments: 'numbers.pdf',
      size_bytes: 2048,
    });
    assert.deepEqual(second, {
      id: 'm2',
      thread_id: 't2',
      date: '2025-12-31T00:00:00.000Z',
      from: null,
      to: null,
      cc: null,
      subject: 'Only HTML', // the header name is matched without its case
      labels: 'SENT',
      snippet: null,
      body_text: 'Tom & Jerry <3', // HTML only: the markup and the style go, the entities are decoded
      attachments: '',
      size_bytes: null,
    });
    assert.equal(fake.g.lists.length, 2);
    assert.equal(fake.g.lists[0]?.searchParams.get('pageToken'), null);
    assert.equal(fake.g.lists[1]?.searchParams.get('pageToken'), 'page-2');
    assert.deepEqual(source.stats?.(), { requests: 5, messages_listed: 3, messages_read: 2, messages_gone: 1 });
    assert.deepEqual(batches.at(-1)?.cursorAfter, { seen: 2 }, 'the cursor is written when a batch is made; m3 came after the last one');
  });

  it('a small mailbox is one batch', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-ok');
    const whole = await collect(open(fakeGoogle(), stateDir));
    assert.equal(whole.length, 1);
    assert.deepEqual(whole[0]?.refs, ['m1', 'm2']);
  });

  it('the query goes to Gmail as the search it is', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-ok');
    const fake = fakeGoogle();
    await collect(open(fake, stateDir, 'in:inbox -category:promotions'));
    assert.equal(fake.g.lists[0]?.searchParams.get('q'), 'in:inbox -category:promotions');
  });

  it('a token Gmail refuses is renewed once, and the read goes on', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-stale');
    const fake = fakeGoogle({ stale: true });
    const rows = (await collect(open(fake, stateDir))).flatMap((b) => b.rows);
    assert.deepEqual(rows.map((r) => r.id), ['m1', 'm2']);
    assert.equal(fake.g.refreshes, 1, 'one renewal, not one per request');
  });

  it('a read the quota refused is waited out and read again', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-ok');
    const fake = fakeGoogle({ rateLimitOnce: 'm2' });
    const source = open(fake, stateDir);
    const rows = (await collect(source)).flatMap((b) => b.rows);
    assert.deepEqual(rows.map((r) => r.id), ['m1', 'm2']);
    assert.equal(source.stats?.().requests, 6, 'the refused read counts as a request too');
  });

  it('check reads the profile; a grant without the Gmail scope fails as forbidden', async () => {
    const stateDir = dir();
    seed(stateDir, 'at-ok');
    const ok = open(fakeGoogle(), stateDir).check;
    assert.ok(ok);
    assert.equal(await ok(), null);

    const refused = open(fakeGoogle({ profileStatus: 403 }), stateDir).check;
    assert.ok(refused);
    await assert.rejects(refused(), (e) => {
      assert.ok(e instanceof OrbitError);
      assert.equal(e.where, 'source');
      assert.equal(e.details?.class, 'forbidden');
      return true;
    });
  });

  it('the catalog is one collection of records, keyed by message id', () => {
    const source = open(fakeGoogle(), dir());
    const [c] = source.catalog();
    assert.equal(c?.name, 'messages');
    assert.equal(c?.nature, 'records');
    assert.deepEqual(c?.sync_modes, ['full_refresh']);
    assert.deepEqual(c?.default_primary_key, ['id']);
  });
});

describe('a consent with only Gmail scopes (the subject is the mailbox address)', () => {
  it('stores the account under the mailbox, and the source reads it with the new grant', async () => {
    const stateDir = dir();
    const fake = fakeGoogle();
    const q = (u: string) => new URL(u).searchParams;
    const browse = (u: string) => {
      void realFetch(`${q(u).get('redirect_uri')}?code=code-1&state=${q(u).get('state')}`).then((r) => r.text()).catch(() => {});
    };
    const label = await consent('mail', { env, stateDir, integrations, fetch: fake.fetch, retry: fastRetry, openUrl: browse, waitMs: 5_000 });
    assert.equal(label, 'me@example.test');
    const stored = openVault(stateDir, env).load('local:mail');
    assert.deepEqual(stored?.subject, { id: 'me@example.test', label: 'me@example.test' });

    const rows = (await collect(open(fake, stateDir, undefined, 'local:mail'))).flatMap((b) => b.rows);
    assert.deepEqual(rows.map((r) => r.id), ['m1', 'm2']);
  });

  it('a Drive grant still names its subject by the permission id', async () => {
    const fake = fakeGoogle();
    const http = httpClient({ label: 'test', fetch: fake.fetch, retry: fastRetry });
    assert.deepEqual(await providerOf('google').subject(http, { access_token: 'at' }, [DRIVE]), {
      ok: true,
      value: { id: 'perm-1', label: 'me@example.test' },
    });
    assert.deepEqual(await providerOf('google').subject(http, { access_token: 'at' }, [GMAIL]), {
      ok: true,
      value: { id: 'me@example.test', label: 'me@example.test' },
    });
  });

  it('Gmail is a restricted scope: a public integration may not ask for it, a personal one may', () => {
    const pub = { provider: 'google', client_id_env: 'GID', scopes: [GMAIL], audience: 'public' };
    assert.equal(integrationSchema.safeParse(pub).success, false);
    assert.match(JSON.stringify(integrationSchema.safeParse(pub).error?.issues), /gmail\.readonly/);
    assert.equal(integrationSchema.safeParse({ ...pub, audience: 'personal' }).success, true);
  });
});

describe('the config checks a gmail job the way it checks a Drive job', () => {
  const configDir = dir();
  const config = (account: string) => {
    const file = join(configDir, `${randomBytes(4).toString('hex')}.yaml`);
    writeFileSync(
      file,
      `integrations:
  mail: { provider: google, client_id_env: GID, scopes: [${GMAIL}] }
  notes: { provider: notion, client_id_env: NID, client_secret_env: NSEC }
jobs:
  - name: inbox
    source: { type: gmail, account: ${account} }
    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: rift, table: mail }
`,
    );
    return file;
  };

  it('a local account must name a Google integration in the config', () => {
    assert.equal(loadConfig(config('local:mail')).jobs[0]?.source.type, 'gmail');
    assert.throws(() => loadConfig(config('local:absent')), /no integrations entry named 'absent'/);
    assert.throws(() => loadConfig(config('local:notes')), /integration 'notes' is notion, and a Drive or Gmail source needs a google one/);
  });

  it('a hosted account is checked against the vault at run time, not here', () => {
    assert.equal(loadConfig(config('acct_123')).jobs[0]?.source.type, 'gmail');
  });
});
