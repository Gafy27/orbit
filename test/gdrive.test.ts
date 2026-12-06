import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { gdriveSettings } from '../src/adapters/google/gdrive.ts';

// The gdrive source (P6.2, P6.3) end to end: a consent through `orbit auth`, then `orbit run` pushes a fake Drive tree
// into a fake Rift branch. Both sides are in-memory fakes that answer the routes the connectors call.

const realFetch = globalThis.fetch;
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fastRetry = { base_ms: 0, cap_ms: 0 };
const TOKEN_KEY = randomBytes(32).toString('base64');
const RIFT_KEY = 'rift-agent-key-for-tests';

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  version: string;
  body?: string; // a binary's bytes, or a Google-native file's export text
  canDownload?: boolean;
}

// The tree each test starts from. A fresh copy per test, because tests change it.
const tree = (): DriveFile[] => [
  { id: 'root', name: 'Contracts', mimeType: 'application/vnd.google-apps.folder', parents: [], version: '1' },
  { id: 'root-terms-1', name: 'Terms.pdf', mimeType: 'application/pdf', parents: ['root'], version: '1', body: 'terms v1' },
  { id: 'root-terms-2', name: 'Terms.pdf', mimeType: 'application/pdf', parents: ['root'], version: '1', body: 'terms duplicate' },
  { id: 'notes', name: 'Notes', mimeType: 'application/vnd.google-apps.folder', parents: ['root'], version: '1' },
  { id: 'plan', name: 'Plan.txt', mimeType: 'text/plain', parents: ['notes'], version: '1', body: 'plan v1' },
  { id: 'brief', name: 'Brief', mimeType: 'application/vnd.google-apps.document', parents: ['root'], version: '3', body: 'brief text' },
  { id: 'sketch', name: 'Sketch', mimeType: 'application/vnd.google-apps.drawing', parents: ['root'], version: '1' },
  { id: 'shortcut', name: 'Shortcut to Plan', mimeType: 'application/vnd.google-apps.shortcut', parents: ['root'], version: '1' },
];

// One Google: the consent and token endpoints, Drive's listing, download and export, and a switch to refuse a file.
function fakeGoogle(files: DriveFile[]) {
  const g = { files, downloads: [] as string[], exports: [] as string[], refuse: new Set<string>() };
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return realFetch(url, init);
    if (url.hostname === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(String(init.body));
      return json({ access_token: `token-${form.get('grant_type')}`, expires_in: 3600, refresh_token: 'refresh-1' });
    }
    if (url.hostname !== 'www.googleapis.com') return json({ error: 'not_found' }, 404);
    if (url.pathname === '/drive/v3/about') return json({ user: { emailAddress: 'person@example.test', permissionId: 'perm-1' } });
    if (url.pathname === '/drive/v3/files') {
      const parent = /^'(.*)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1] ?? '';
      const children = g.files.filter((f) => f.parents.includes(parent));
      return json({
        files: children.map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          version: f.version,
          ...(f.body !== undefined && !f.mimeType.startsWith('application/vnd.google-apps.') && { md5Checksum: md5(f.body) }),
          capabilities: { canDownload: f.canDownload !== false },
        })),
      });
    }
    const match = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(url.pathname);
    if (match) {
      const id = match[1] ?? '';
      const file = g.files.find((f) => f.id === id);
      if (!file) return json({ error: { code: 404 } }, 404);
      if (match[2] === '/export') {
        g.exports.push(id);
        return new Response(`export of ${file.body ?? ''}`);
      }
      if (g.refuse.has(id)) return json({ error: { code: 403, message: 'The user does not have sufficient permissions' } }, 403);
      g.downloads.push(id);
      return new Response(file.body ?? '');
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof globalThis.fetch;
  const browse = (u: string) => {
    const q = new URL(u).searchParams;
    void realFetch(`${q.get('redirect_uri')}?code=code-1&state=${q.get('state')}`).then((r) => r.text()).catch(() => {});
  };
  return { g, fetch, browse };
}

// One Rift branch: objects by path with their checksum, commits in order. Preconditions as P6.4 D4 names them.
function fakeRift() {
  const objects = new Map<string, { md5: string; bytes: Buffer }>();
  const commits: string[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== 'rift.example') return json({ error: 'not_found' }, 404);
    const route = url.pathname.split('/').pop();
    // put is POST /put with the path in the body; stat and delete keep the path in the query (P6.4 D5).
    const path = route === 'put' ? String(JSON.parse(String(init.body ?? '{}')).path ?? '') : (url.searchParams.get('path') ?? '');
    const headers = (init.headers ?? {}) as Record<string, string>;
    // The session route exchanges the agent key; the file routes accept only the session token it issued (P6.4 D8).
    if (route === 'session') return json({ session_token: 'rst_session-1', expires_in: 1800 }, 201);
    if (headers.Authorization !== 'Bearer rst_session-1') return json({ error: 'unauthorized' }, 401);
    if (route === 'commit') {
      commits.push(JSON.parse(String(init.body)).message);
      return json({});
    }
    if (route === 'stat') {
      const o = objects.get(path);
      return o ? json({ checksum: o.md5 }) : json({ error: 'not_found' }, 404);
    }
    const current = objects.get(path);
    const refused =
      (headers['If-None-Match'] === '*' && current !== undefined) ||
      (headers['If-Match'] !== undefined && current?.md5 !== headers['If-Match']);
    if (refused) return json({ error: 'precondition' }, 412);
    if (init.method === 'DELETE') {
      objects.delete(path);
      return json({});
    }
    const bytes = Buffer.from(JSON.parse(String(init.body)).content_base64, 'base64');
    objects.set(path, { md5: md5(bytes), bytes });
    return json({});
  }) as typeof globalThis.fetch;
  return { objects, commits, fetch };
}

let dir: string;
let logs: Record<string, unknown>[];
const log = (e: Record<string, unknown>) => logs.push(e);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-gdrive-'));
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A job file with one Drive job into one Rift branch. `job` adds job-level keys (indented four spaces).
function configFile(opts: { source?: string; job?: string[] } = {}): string {
  const path = join(dir, 'orbit.yaml');
  writeFileSync(
    path,
    [
      'timezone: UTC',
      'integrations:',
      '  drive:',
      '    provider: google',
      '    client_id_env: GID',
      '    client_secret_env: GSEC',
      '    scopes: [https://www.googleapis.com/auth/drive.readonly]',
      'jobs:',
      '  - name: contracts',
      `    source: ${opts.source ?? '{ type: gdrive, account: local:drive, folder_id: root }'}`,
      '    target: { type: rift, base_url: https://rift.example, space: orbit, branch: agent/orbit/drive-contracts, key_env: RIFT_KEY }',
      ...(opts.job ?? []),
    ].join('\n'),
  );
  return path;
}

const envFor = (configPath: string) => ({
  ORBIT_CONFIG: configPath,
  ORBIT_STATE_DIR: join(dir, 'state'),
  ORBIT_TOKEN_KEYS: JSON.stringify([{ kid: 'k1', key: TOKEN_KEY }]),
  GID: 'client-id',
  GSEC: 'client-secret',
  RIFT_KEY,
});

// Both fakes, wired into one fetch, and one consent done through the CLI.
async function consented(configPath: string, drive: DriveFile[] = tree()) {
  const google = fakeGoogle(drive);
  const rift = fakeRift();
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    return (host === 'rift.example' ? rift.fetch : google.fetch)(input, init);
  }) as typeof globalThis.fetch;
  const env = envFor(configPath);
  const code = await main(['auth', 'drive'], { env, log, fetch, retry: fastRetry, openUrl: google.browse });
  assert.equal(code, 0);
  const run = (args: string[] = ['run']) => main(args, { env, log, fetch, retry: fastRetry });
  return { google, rift, run };
}

const summaryOf = () => {
  const s = logs.filter((e) => e.event === 'summary').at(-1);
  assert.ok(s, 'a summary line was logged');
  return s;
};

describe('the gdrive source: consent, then a Drive tree into a Rift branch (P6.2, P6.1 D5)', () => {
  it('consent is stored once; the first run writes the tree and makes one commit that carries the cursor', async () => {
    const { google, rift, run } = await consented(configFile());
    assert.ok(logs.some((e) => e.event === 'auth_stored' && e.subject === 'person@example.test'));

    assert.equal(await run(), 0);
    assert.deepEqual([...rift.objects.keys()].sort(), ['Brief.docx', 'Notes/Plan.txt', 'Terms-root-ter.pdf', 'Terms.pdf']);
    assert.equal(rift.objects.get('Notes/Plan.txt')?.bytes.toString(), 'plan v1');
    assert.equal(rift.objects.get('Brief.docx')?.bytes.toString(), 'export of brief text');
    assert.deepEqual(google.g.downloads.sort(), ['plan', 'root-terms-1', 'root-terms-2']);
    assert.deepEqual(google.g.exports, ['brief']);

    assert.equal(rift.commits.length, 1);
    assert.match(rift.commits[0] ?? '', /^orbit: 4 written, 0 removed, 0 unchanged\norbit-cursor: /);
    const s = summaryOf();
    assert.equal(s.exit_code, 0);
    assert.equal(s.rows_read, 4);
    assert.equal(s.rows_sent, 4);
    assert.equal(s.skipped_shortcut, 1, 'a shortcut is skipped, not written (P6.2 D4)');
    assert.equal(s.skipped_unsupported, 1, 'a Google type that cannot be exported is skipped');
  });

  it('a second run with nothing changed reads the tree and writes nothing', async () => {
    const { google, rift, run } = await consented(configFile());
    await run();
    const downloadsAfterFirst = google.g.downloads.length + google.g.exports.length;
    logs = [];

    assert.equal(await run(), 0);
    assert.equal(rift.commits.length, 1, 'no second commit');
    assert.equal(google.g.downloads.length + google.g.exports.length, downloadsAfterFirst, 'no file is downloaded again');
    assert.equal(summaryOf().rows_sent, 0);
  });

  it('a changed file is written again; a move is a moved removal and a new put; a deleted file stays in append_dedup', async () => {
    const drive = tree();
    const { google, rift, run } = await consented(configFile(), drive);
    await run();

    // Edit Plan.txt, move Terms.pdf into Notes, and delete Brief from Drive.
    const plan = drive.find((f) => f.id === 'plan');
    if (plan) Object.assign(plan, { version: '2', body: 'plan v2', parents: ['root'] }); // moved out of Notes and edited
    const terms = drive.find((f) => f.id === 'root-terms-1');
    if (terms) Object.assign(terms, { parents: ['notes'], version: '2', body: 'terms v2' }); // moved and edited
    google.g.files.splice(google.g.files.findIndex((f) => f.id === 'brief'), 1);
    logs = [];

    assert.equal(await run(), 0);
    assert.equal(rift.objects.get('Plan.txt')?.bytes.toString(), 'plan v2');
    assert.equal(rift.objects.has('Notes/Plan.txt'), false, 'a file that moved and changed leaves its old path');
    // The duplicate that was tagged now has the plain name, so it moved too; both old paths are removed.
    assert.equal(rift.objects.get('Notes/Terms.pdf')?.bytes.toString(), 'terms v2', 'a file that moved and changed is written at the new path');
    assert.equal(rift.objects.get('Terms.pdf')?.bytes.toString(), 'terms duplicate');
    assert.equal(rift.objects.has('Terms-root-ter.pdf'), false, 'a moved removal always goes (P6.4 D3)');
    assert.equal(rift.objects.has('Brief.docx'), true, 'append_dedup keeps a file that left Drive (P6.4 D7)');
    assert.match(rift.commits[1] ?? '', /^orbit: 3 written, 3 removed, 0 unchanged/);
  });

  it('with the collection set to overwrite, a deleted file is removed from the branch', async () => {
    const drive = tree();
    const { google, rift, run } = await consented(
      configFile({ job: ['    collections: [{ name: files, destination_sync_mode: overwrite }]'] }),
      drive,
    );
    await run();
    google.g.files.splice(google.g.files.findIndex((f) => f.id === 'brief'), 1);
    assert.equal(await run(), 0);
    assert.equal(rift.objects.has('Brief.docx'), false);
  });

  it('a file that cannot be downloaded is a rejected file: the run fails, the rest is written, and the next run retries it', async () => {
    const { google, rift, run } = await consented(configFile());
    google.g.refuse.add('plan');

    assert.equal(await run(), 1, 'a rejected file fails the run (P3.1 D3)');
    assert.equal(summaryOf().reason, 'rejects');
    assert.equal(rift.objects.has('Notes/Plan.txt'), false);
    assert.equal(rift.objects.has('Terms.pdf'), true, 'the other files of the run are written');
    const rejects = join(dir, 'state', 'rejects', 'contracts');
    const [file] = readdirSync(rejects);
    const line = JSON.parse(readFileSync(join(rejects, file ?? ''), 'utf8').trim());
    assert.equal(line.source_ref, 'drive:plan');
    assert.equal(line.reason, 'forbidden');
    assert.equal(JSON.stringify(line).includes('plan v1'), false, 'the rejects file holds no file content');

    google.g.refuse.clear();
    assert.equal(await run(), 0, 'the file is read on the next run, and the run is clean');
    assert.equal(rift.objects.get('Notes/Plan.txt')?.bytes.toString(), 'plan v1');
  });

  it('a dry run lists the tree, downloads and exports nothing, and writes nothing to Rift', async () => {
    const { google, rift, run } = await consented(configFile());
    assert.equal(await run(['run', '--dry-run']), 0);
    assert.equal(google.g.downloads.length + google.g.exports.length, 0);
    assert.equal(rift.objects.size, 0);
    assert.equal(rift.commits.length, 0);
    assert.ok(logs.some((e) => e.event === 'dry_run'));
  });

  it('orbit check reads the root with this grant; a root that does not exist is a config error', async () => {
    const { run } = await consented(configFile());
    const checked = await run(['check']);
    assert.equal(checked, 0);
    assert.ok(logs.some((e) => e.event === 'check' && e.supported === true));

    const missing = configFile({ source: '{ type: gdrive, account: local:drive, folder_id: nowhere }' });
    const { run: runMissing } = await consented(missing);
    assert.equal(await runMissing(['check']), 2);
  });

  it('a Drive source that names no account, or both roots, is a config error before anything is sent', async () => {
    assert.equal(await main(['run'], { env: envFor(configFile({ source: '{ type: gdrive, account: local:nope, folder_id: root }' })), log }), 2);
    assert.equal(
      await main(['run'], {
        env: envFor(configFile({ source: '{ type: gdrive, account: local:drive, folder_id: root, shared_drive_id: drive1 }' })),
        log,
      }),
      2,
    );
    assert.equal(gdriveSettings.safeParse({ type: 'gdrive', account: 'local:drive' }).success, false, 'one root is required');
  });
});
