import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig, type Job } from '../src/config.ts';
import { connectSchema, Outbox, startConnect } from '../src/connect.ts';
import { integrationSchema } from '../src/providers.ts';
import { gdriveSettings, gdriveSource } from '../src/adapters/google/gdrive.ts';
import { MAX_SELECTION, openVault, type Fields } from '../src/vault.ts';

// P6.9: a public Google integration (drive.file) and the Picker. The config refuses a restricted scope (L1); the connect flow
// ends in the Picker page and stores only what that page posts (L2); a Drive job reads its own account's selection (L3).

const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
const OWNER = 'org_1:user_1';
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const pub = { provider: 'google', client_id_env: 'GID', client_secret_env: 'GSEC', scopes: [DRIVE_FILE], audience: 'public', picker: { api_key_env: 'PKEY', app_id: '123456789' } };

describe('the public integration (P6.9 D1, L1)', () => {
  it('may ask for drive.file and nothing restricted; a personal one may ask for drive.readonly', () => {
    assert.equal(integrationSchema.safeParse(pub).success, true);
    const bad = integrationSchema.safeParse({ ...pub, scopes: [DRIVE_FILE, DRIVE_READONLY] });
    assert.equal(bad.success, false);
    assert.match(JSON.stringify(bad.error?.issues), /drive\.readonly/);
    assert.equal(integrationSchema.safeParse({ ...pub, audience: 'personal', scopes: [DRIVE_READONLY] }).success, true);
    assert.equal(integrationSchema.parse({ provider: 'google', client_id_env: 'G', scopes: [DRIVE_READONLY] }).audience, 'personal', 'the default is the single-owner mode');
  });

  it('a picker needs a project number and belongs to Google only', () => {
    assert.equal(integrationSchema.safeParse({ ...pub, picker: { api_key_env: 'PKEY', app_id: 'my-app' } }).success, false);
    assert.equal(integrationSchema.safeParse({ provider: 'notion', client_id_env: 'N', client_secret_env: 'S', picker: pub.picker }).success, false);
  });
});

describe('the picked source setting (P6.9 D2)', () => {
  it('sets exactly one of folder_id, shared_drive_id and picked', () => {
    const base = { type: 'gdrive', account: 'acct_1' };
    assert.equal(gdriveSettings.safeParse({ ...base, picked: true }).success, true);
    assert.equal(gdriveSettings.safeParse({ ...base, picked: true, folder_id: 'root' }).success, false);
    assert.equal(gdriveSettings.safeParse(base).success, false);
    assert.equal(gdriveSettings.safeParse({ ...base, picked: false }).success, false);
  });
});

describe('picked in the config (P6.9 D2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cfg-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const config = (account: string) => {
    const file = join(dir, `${randomBytes(4).toString('hex')}.yaml`);
    writeFileSync(
      file,
      `integrations:
  pub: { provider: google, client_id_env: GID, scopes: [${DRIVE_FILE}], audience: public }
jobs:
  - name: files
    source: { type: gdrive, account: ${account}, picked: true }
    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: o, table: t }
`,
    );
    return file;
  };

  it('needs a hosted account: the Picker belongs to the connect flow, so a local account has nothing picked', () => {
    assert.equal(loadConfig(config('acct_7f3a')).jobs[0]?.source.type, 'gdrive');
    assert.throws(() => loadConfig(config('local:pub')), /picked needs a hosted account/);
  });
});

describe('the selection in the vault (P6.9 D2, L2)', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'orbit-select-'));
  const env = { ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: randomBytes(32).toString('base64') }]) };
  after(() => rmSync(stateDir, { recursive: true, force: true }));

  const fields = (extra: Partial<Fields> = {}): Fields => ({
    integration: 'pub',
    provider: 'google',
    owner: OWNER,
    subject: { id: 'perm-1', label: 'me@example.com' },
    scopes: [DRIVE_FILE],
    refresh_token: 'rt-1',
    status: 'active',
    connected_at: 1,
    refreshed_at: 1,
    ...extra,
  });

  it('adds ids without removing one or touching the token, and refuses an account that is not there or a full one', () => {
    const vault = openVault(stateDir, env);
    assert.deepEqual(vault.select('acct_none', ['a']), { ok: false, reason: 'missing' });
    assert.equal(vault.write('acct_1', 0, fields()).ok, true);
    assert.deepEqual(vault.select('acct_1', ['a', 'b']), { ok: true, selection: ['a', 'b'] });
    assert.deepEqual(vault.select('acct_1', ['b', 'c']), { ok: true, selection: ['a', 'b', 'c'] });
    const stored = vault.load('acct_1');
    assert.equal(stored?.refresh_token, 'rt-1');
    assert.equal(stored?.version, 3);
    assert.deepEqual(vault.select('acct_1', Array.from({ length: MAX_SELECTION }, (_, i) => `f${i}`)), { ok: false, reason: 'full' });
    assert.deepEqual(vault.read('acct_1')?.selection, ['a', 'b', 'c'], 'a refused add changes nothing');
  });
});

describe('the Picker step of the connect flow (P6.9 D5)', () => {
  const env = {
    GID: 'gid',
    GSEC: 'gsec',
    PKEY: 'picker-key',
    SERVER_KEY: 'server-key',
    EVENTS_KEY: 'events-key',
    ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: randomBytes(32).toString('base64') }]),
  };
  const integrations = { pub: integrationSchema.parse(pub), plain: integrationSchema.parse({ ...pub, picker: undefined, audience: 'personal' }) };
  const stop = new AbortController();
  let stateDir = '';
  let listener: Awaited<ReturnType<typeof startConnect>>;
  let base = '';

  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'at-live-1', expires_in: 3600, refresh_token: 'rt-secret', scope: DRIVE_FILE });
    if (url.startsWith('https://www.googleapis.com/drive/v3/about')) return json({ user: { emailAddress: 'me@example.com', permissionId: 'perm-1' } });
    if (url === 'https://host.example/events') return new Response(null, { status: 204 });
    return realFetch(input, init);
  };

  before(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'orbit-picker-'));
    const cfg = connectSchema.parse({
      port: 0,
      public_base_url: 'http://127.0.0.1',
      return_origins: ['https://host.example'],
      events_url: 'https://host.example/events',
      events_key_env: 'EVENTS_KEY',
      server_keys_env: ['SERVER_KEY'],
    });
    listener = await startConnect(cfg, { env, stateDir, integrations, outbox: new Outbox(), log: () => {}, stop: stop.signal, fetch: fake, sendEveryMs: 20 });
    base = `http://127.0.0.1:${listener.port}`;
  });
  after(async () => {
    stop.abort();
    await listener.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${env.SERVER_KEY}`, 'Content-Type': 'application/json' } });
  const cookieOf = (r: Response) => (r.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';

  // Consent, as far as the redirect to the next page.
  async function consent(integration: string, account_id?: string) {
    const made = await api('/v1/connect/sessions', {
      method: 'POST',
      body: JSON.stringify({ integration, owner: OWNER, return_to: 'https://host.example/done', ...(account_id && { account_id }) }),
    });
    const start = await fetch(`${base}${new URL(((await made.json()) as { url: string }).url).pathname}`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    return fetch(`${base}/connect/callback?code=c&state=${state}`, { redirect: 'manual', headers: { Cookie: cookieOf(start) } });
  }
  const pick = (path: string, ids: string[], cookie: string) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
  const accounts = async () => ((await (await api(`/v1/accounts?owner=${encodeURIComponent(OWNER)}`)).json()) as { accounts: { id: string; selected: number }[] }).accounts;

  let account = '';
  let path = '';

  it('sends the browser to the Picker page, not back to the host, and the page holds the token and the key', async () => {
    const r = await consent('pub');
    assert.equal(r.status, 302);
    path = r.headers.get('location') ?? '';
    assert.match(path, /^\/connect\/pick\/[A-Za-z0-9_-]+$/);
    const cookie = cookieOf(r);

    assert.equal((await fetch(`${base}${path}`)).status, 400, 'no cookie, no page');
    const page = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    const html = await page.text();
    assert.match(html, /at-live-1/);
    assert.match(html, /picker-key/);
    assert.match(html, /123456789/);
    assert.doesNotMatch(html, /rt-secret/, 'the refresh token never leaves Orbit');

    assert.equal((await pick(path, ['file1', 'file2'], 'orbit_connect=forged')).status, 400, 'a forged cookie is refused');
    const done = await pick(path, ['file1', 'file2'], cookie);
    assert.equal(done.status, 200);
    const to = new URL(((await done.json()) as { to: string }).to);
    assert.equal(to.origin, 'https://host.example');
    assert.equal(to.searchParams.get('outcome'), 'success');
    account = to.searchParams.get('account') ?? '';
    assert.deepEqual(openVault(stateDir, env).read(account)?.selection, ['file1', 'file2']);
    assert.equal((await pick(path, ['file3'], cookie)).status, 400, 'the step is over once the ids are posted, and the token is gone');
  });

  it('refuses an id that is not a Drive file id, and a body that names anything else', async () => {
    const r = await consent('pub', account);
    const cookie = cookieOf(r);
    const p = r.headers.get('location') ?? '';
    assert.equal((await pick(p, ['../etc'], cookie)).status, 400);
    const extra = await fetch(`${base}${p}`, { method: 'POST', headers: { Cookie: cookie }, body: JSON.stringify({ ids: [], account: 'acct_other' }) });
    assert.equal(extra.status, 400);
  });

  it('a reconnect keeps the account and what was picked, and adds the new picks', async () => {
    const r = await consent('pub', account);
    const done = await pick(r.headers.get('location') ?? '', ['file2', 'file3'], cookieOf(r));
    assert.equal(done.status, 200);
    assert.deepEqual(openVault(stateDir, env).read(account)?.selection, ['file1', 'file2', 'file3']);
    const listed = await accounts();
    assert.deepEqual(listed.map((a) => [a.id, a.selected]), [[account, 3]], 'still one account');
  });

  it('the host reads how many files, never which, and no token', async () => {
    const text = await (await api(`/v1/accounts/${account}?owner=${encodeURIComponent(OWNER)}`)).text();
    assert.equal((JSON.parse(text) as { selected: number }).selected, 3);
    assert.doesNotMatch(text, /file1|rt-secret|at-live/);
  });

  it('an integration without a picker goes straight back to the host', async () => {
    const r = await consent('plain');
    assert.equal(new URL(r.headers.get('location') ?? '').origin, 'https://host.example');
  });
});

describe('a Drive job under a picked selection (P6.9 D2, L3)', () => {
  const env = { ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: randomBytes(32).toString('base64') }]) };
  const integrations = { pub: integrationSchema.parse(pub) };
  let stateDir = '';
  const asked: string[] = [];
  const drive: Record<string, Record<string, unknown>> = {
    mine1: { id: 'mine1', name: 'Contract.pdf', mimeType: 'application/pdf', version: '2', md5Checksum: 'aa', capabilities: { canDownload: true } },
    mine2: { id: 'mine2', name: 'Contract.pdf', mimeType: 'application/pdf', version: '1', md5Checksum: 'bb' },
    trashed: { id: 'trashed', name: 'Old.pdf', mimeType: 'application/pdf', trashed: true },
    folder: { id: 'folder', name: 'Folder', mimeType: 'application/vnd.google-apps.folder' },
    theirs: { id: 'theirs', name: 'Secret.pdf', mimeType: 'application/pdf', version: '1' },
  };
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const id = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1] ?? '';
    asked.push(id);
    const file = drive[id];
    if (file === undefined) return json({ error: { code: 404 } }, 404);
    return url.searchParams.get('alt') === 'media' ? new Response(`bytes of ${id}`) : json(file);
  }) as typeof fetch;

  before(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'orbit-job-'));
    const vault = openVault(stateDir, env);
    const base = { integration: 'pub', provider: 'google' as const, owner: OWNER, scopes: [DRIVE_FILE], refresh_token: 'rt', access: { token: 'at', expires_at: Date.now() + 3_600_000 }, status: 'active' as const, connected_at: 1, refreshed_at: 1 };
    vault.write('acct_mine', 0, { ...base, subject: { id: 'p1', label: 'a' }, selection: ['mine1', 'mine2', 'trashed', 'folder', 'gone'] });
    vault.write('acct_theirs', 0, { ...base, subject: { id: 'p2', label: 'b' }, selection: ['theirs'] });
    vault.write('acct_empty', 0, { ...base, subject: { id: 'p3', label: 'c' } });
  });
  after(() => rmSync(stateDir, { recursive: true, force: true }));

  const open = (account: string) => gdriveSource({ name: 'picked' } as Job, gdriveSettings.parse({ type: 'gdrive', account, picked: true }), env, { stateDir, integrations, fetch: fetchFn, retry: { base_ms: 0, cap_ms: 0 } });

  it('reads the files the account picked and no others, and skips trash, folders and files Drive no longer shows', async () => {
    const source = open('acct_mine');
    const batches = [];
    for await (const b of source.batches(null)) batches.push(b);
    const puts = batches.flatMap((b) => b.files ?? []).map((f) => f.change.path).sort();
    assert.deepEqual(puts, ['Contract-mine2.pdf', 'Contract.pdf'].sort(), 'two files with one name: the later id is tagged');
    assert.ok(!asked.includes('theirs'), "another account's file is never asked for");
    assert.equal(source.stats?.().skipped_folder, 1);
  });

  it('a file that left the selection set (deleted in Drive) is removed on the next run', async () => {
    const source = open('acct_mine');
    let cursor: unknown = null;
    for await (const b of source.batches(null)) cursor = b.cursorAfter;
    delete drive.mine2;
    const removed = [];
    for await (const b of open('acct_mine').batches(cursor as never)) removed.push(...(b.files ?? []).map((f) => f.change.op));
    assert.deepEqual(removed, ['remove']);
  });

  it('check says an account with no picks has nothing to read, and a vanished account is an error, not an empty list', async () => {
    assert.match((await open('acct_empty').check?.()) ?? '', /no picked files/);
    assert.equal(await open('acct_mine').check?.(), null);
    await assert.rejects(() => open('acct_gone').check?.() ?? Promise.resolve(null), /no connected account/);
  });
});
