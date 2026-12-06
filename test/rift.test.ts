import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { destinationSyncMode, resolveCatalog, sourceCollection } from '../src/contract.ts';
import { DESTINATIONS } from '../src/destination.ts';
import { openRift, riftPath, riftSettings, safeSegment, riftDestination } from '../src/adapters/rift/index.ts';
import { OrbitError } from '../src/error.ts';
import type { FileItem, Source } from '../src/source.ts';

// P6.4 (the Rift sink) and P7.3 D3 (the Rift connector's own rules). The wire calls are checked against an in-memory
// fake that follows the routes and preconditions P6.4 D1 and D4 name. The fake proves the logic, not Rift's wire
// format: that is still to be checked against a live space (see the connector's note).

const env = { RIFT_KEY: 'rift-secret-key-123' };
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');

let dir: string;
let counter: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-rift-'));
  counter = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Settings as a job file would hold them. Defaults are the connector's own.
const settingsWith = (over: Record<string, unknown> = {}) =>
  riftSettings.parse({
    type: 'rift',
    base_url: 'https://rift.example',
    space: 'orbit',
    branch: 'agent/orbit/drive-contracts',
    key_env: 'RIFT_KEY',
    ...over,
  });

// An in-memory Rift: objects by path, commits in order, every request kept. `hook` runs before a put, to simulate
// another writer between a read and a write.
function fakeRift(hook?: (path: string, objects: Map<string, Buffer>) => void) {
  const objects = new Map<string, Buffer>();
  const commits: { branch: string; message: string }[] = [];
  const calls: { method: string; route: string; path: string | null; headers: Record<string, string> }[] = [];
  let puts = 0;
  let sessions = 0;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const route = u.pathname.split('/').pop() ?? '';
    const headers = { ...(init.headers as Record<string, string> | undefined) };
    const method = init.method ?? 'GET';
    const path = u.searchParams.get('path');
    calls.push({ method, route, path, headers });
    // Rift's session route: the agent key (any bearer that is not a session token) buys a 30-minute session token (P6.4 D8).
    if (route === 'session') {
      if ((headers.Authorization ?? '').startsWith('Bearer rst_')) return reply(401, { code: 'unauthorized' });
      sessions++;
      return reply(201, { session_token: `rst_session-${sessions}`, expires_in: 1800 });
    }
    // The file routes refuse the agent key (rk_) and accept only a session token the session route issued.
    if (!/^Bearer rst_session-\d+$/.test(headers.Authorization ?? '')) {
      return reply(401, { code: 'unauthorized', message: 'missing or invalid API key' });
    }
    if (route === 'commit') {
      const { branch, message } = JSON.parse(String(init.body)) as { branch: string; message: string };
      commits.push({ branch, message });
      return reply(200, {});
    }
    if (route === 'stat') {
      const obj = objects.get(path ?? '');
      return obj ? reply(200, { checksum: md5(obj) }) : reply(404, { code: 'not_found' });
    }
    // object: PUT is a conditional create or replace, DELETE a conditional remove (P6.4 D4, D7). The object is read when
    // the precondition is checked, so a write that lands between a read and a put is seen.
    // put is POST /put with the branch, path and bytes in the body; the object route takes DELETE only (a PUT there is a 405).
    const body = init.body ? (JSON.parse(String(init.body)) as { path?: string; content_base64?: string }) : {};
    const key = route === 'put' ? (body.path ?? '') : (path ?? '');
    const refusedIf = (): Response | undefined => {
      const current = objects.get(key);
      const ifMatch = headers['If-Match'];
      if (headers['If-None-Match'] === '*' && current) return reply(412, { code: 'precondition_failed' });
      if (ifMatch !== undefined && (!current || md5(current) !== ifMatch)) return reply(412, { code: 'precondition_failed' });
      return undefined;
    };
    if (route === 'put' && method === 'POST') {
      puts++;
      hook?.(key, objects);
      const refused = refusedIf();
      if (refused) return refused;
      objects.set(key, Buffer.from(body.content_base64 ?? '', 'base64'));
      return reply(200, {});
    }
    if (method === 'DELETE') {
      if (!objects.has(key)) return reply(404, { code: 'not_found' });
      const refused = refusedIf();
      if (refused) return refused;
      objects.delete(key);
      return reply(200, {});
    }
    return reply(405, { code: 'method' });
  }) as typeof globalThis.fetch;
  return { fetch, objects, commits, calls, puts: () => puts, sessions: () => sessions };
}

// A file on disk and the change that names it. `ref` is the source's own id for the file.
function file(op: 'put' | 'remove', rel: string, content: string | Buffer = '', ref = rel, moved = false): FileItem {
  if (op === 'remove') return { change: { op, path: rel, moved }, source_ref: ref };
  const local = join(dir, `f${counter++}.bin`);
  writeFileSync(local, content);
  return { change: { op, path: rel, local_path: local }, source_ref: ref };
}

const open = (fake: ReturnType<typeof fakeRift>, over: Record<string, unknown> = {}, collection_target?: string) =>
  openRift(settingsWith(over), env, { fetch: fake.fetch, retry: { base_ms: 1, cap_ms: 2, tries: 3 }, collection_target });

const KEEP = { sync_mode: 'append_dedup' as const, cursor_after: { page: 2 } };
const MIRROR = { sync_mode: 'overwrite' as const, cursor_after: { page: 2 } };

// ---- settings (zod) -----------------------------------------------------------

describe('rift settings are read from zod (P6.4 D2, D8, P7.3 D3)', () => {
  it('accepts an agent/<name>/<topic> branch, and main and dev', () => {
    assert.equal(settingsWith().branch, 'agent/orbit/drive-contracts');
    assert.equal(settingsWith({ branch: 'main' }).branch, 'main');
    assert.equal(settingsWith({ branch: 'dev' }).branch, 'dev');
  });

  it('refuses empty parts, leading or trailing slashes', () => {
    for (const branch of ['', '/main', 'main/', 'agent//orbit', 'agent/orbit/']) {
      assert.throws(() => settingsWith({ branch }), /parts joined by/, branch);
    }
  });

  it('refuses dots and doubled or edge hyphens in a branch segment (Rift naming rules, P6.4 D2)', () => {
    for (const branch of ['agent/orbit/a.b', 'agent/orbit/a--b', 'agent/orbit/-a', 'agent/orbit/a-', 'dev.x']) {
      assert.throws(() => settingsWith({ branch }), /parts joined by/, branch);
    }
  });

  it('takes the key by variable name or by file reference, exactly one (P6.4 D8)', () => {
    assert.throws(() => settingsWith({ key_env: undefined }), /exactly one/);
    assert.throws(() => settingsWith({ key_file: '/x/key' }), /exactly one/);
    assert.equal(settingsWith({ key_env: undefined, key_file: '/x/key' }).key_file, '/x/key');
  });

  it('requires HTTPS, or HTTP to this machine', () => {
    assert.throws(() => settingsWith({ base_url: 'http://rift.example' }), /https/);
    assert.equal(settingsWith({ base_url: 'http://127.0.0.1:8080' }).base_url, 'http://127.0.0.1:8080');
  });

  it('caps a file at Rift\'s inline limit, and rejects unknown keys', () => {
    assert.throws(() => settingsWith({ max_file_bytes: 1_048_577 }));
    assert.throws(() => settingsWith({ on_remove: 'keep' }), /unrecognized/i);
  });

  it('a path prefix may not climb out of the space', () => {
    assert.throws(() => settingsWith({ path_prefix: 'drive/../other' }), /folders/);
    assert.deepEqual(settingsWith({ path_prefix: 'drive/contracts/' }).path_prefix, ['drive', 'contracts']);
  });
});

// ---- the seam -----------------------------------------------------------------

describe('the Rift destination declares what it accepts (P7.2 D3, D7, P7.3 D3)', () => {
  it('accepts files only, and offers keep (append_dedup) and mirror (overwrite), never append', async () => {
    const t = await open(fakeRift()).describe();
    assert.deepEqual(t.declaration, { accepts: ['files'], sync_modes: ['append_dedup', 'overwrite'] });
    assert.equal(t.declaration.sync_modes.includes(destinationSyncMode.enum.append), false);
  });

  it('is registered beside Cosmos, under its type name', () => {
    assert.equal(DESTINATIONS.rift, riftDestination);
    assert.ok(Object.keys(DESTINATIONS).includes('rift'));
  });

  it('a records collection is refused against it, by the catalog check (P7.2 D5), not by a Rift rule', () => {
    const offered = [sourceCollection.parse({ name: 'orders', nature: 'records', default_primary_key: ['id'] })];
    const resolved = resolveCatalog(undefined, offered, { accepts: ['files'], sync_modes: ['append_dedup', 'overwrite'] });
    assert.match(resolved.problems.join(), /'orders' is records; the destination accepts files/);
  });
});

// ---- paths (P6.4 D3) ----------------------------------------------------------

describe('Rift paths are deterministic and safe (P6.4 D3)', () => {
  it('makes one name safe: separators, control characters, edge dots and spaces, and the empty or dot names', () => {
    assert.equal(safeSegment('a/b\\c'), 'a_b_c');
    assert.equal(safeSegment('ti\u0007tle '), 'title');
    assert.equal(safeSegment('  .hidden.  '), 'hidden');
    assert.equal(safeSegment('..'), '_');
    assert.equal(safeSegment('.'), '_');
    assert.equal(safeSegment(''), '_');
  });

  it('normalises Unicode to one form, so the same name is the same path', () => {
    assert.equal(safeSegment('café'), safeSegment('café'));
  });

  it('places a file under the prefix, with its folders', () => {
    assert.equal(riftPath(['drive', 'contracts'], 'legal/2026/terms.pdf', 512), 'drive/contracts/legal/2026/terms.pdf');
    assert.equal(riftPath([], 'terms.pdf', 512), 'terms.pdf');
  });

  it('returns nothing for a path too long, and a tagged one keeps its extension and fits the limit', () => {
    const rel = `${'n'.repeat(80)}.pdf`;
    assert.equal(riftPath([], rel, 40), undefined);
    const tagged = riftPath(['p'], rel, 40, 'abcd1234');
    assert.ok(tagged && tagged.length <= 40, tagged);
    assert.match(tagged ?? '', /-abcd1234\.pdf$/);
    assert.match(tagged ?? '', /^p\//);
  });
});

// ---- the batch (P6.4 D4 to D7) ---------------------------------------------------

describe('one batch is staged file by file, then committed once with the cursor (P6.4 D5)', () => {
  it('writes a new file with create-only, and commits once with the cursor in the message', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const sent = await dest.send(await dest.describe(), [file('put', 'a.txt', 'hello')], KEEP);
    assert.equal(sent.sent, 1);
    assert.equal(fake.objects.get('a.txt')?.toString(), 'hello');
    const put = fake.calls.find((c) => c.route === 'put');
    assert.equal(put?.headers['If-None-Match'], '*');
    assert.equal(fake.commits.length, 1);
    const [head, cursor] = fake.commits[0]?.message.split('\n') ?? [];
    assert.equal(fake.commits[0]?.branch, 'agent/orbit/drive-contracts');
    assert.match(head ?? '', /^orbit: 1 written, 0 removed, 0 unchanged$/);
    assert.deepEqual(JSON.parse(Buffer.from(cursor?.replace('orbit-cursor: ', '') ?? '', 'base64url').toString()), { page: 2 });
  });

  it('exchanges the agent key once for a session token, sends only that on file routes, and never puts either in a message', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    await dest.send(await dest.describe(), [file('put', 'a.txt', 'x')], KEEP);
    const exchanges = fake.calls.filter((c) => c.route === 'session');
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0]?.headers.Authorization, 'Bearer rift-secret-key-123');
    assert.equal(fake.sessions(), 1);
    assert.ok(fake.calls.filter((c) => c.route !== 'session').every((c) => c.headers.Authorization === 'Bearer rst_session-1'));
    assert.ok(fake.commits.every((c) => !c.message.includes('rift-secret-key-123') && !c.message.includes('rst_')));
  });

  it('renews the session once when a file route answers 401 mid-run, then finishes the write (P6.4 D8)', async () => {
    const fake = fakeRift();
    let expireNext = false;
    const flaky = (async (url: string | URL, init?: RequestInit) => {
      const route = new URL(String(url)).pathname.split('/').pop();
      if (expireNext && route !== 'session') {
        expireNext = false;
        return new Response(JSON.stringify({ code: 'unauthorized' }), { status: 401 });
      }
      return fake.fetch(url, init);
    }) as typeof fetch;
    const dest = openRift(settingsWith(), env, { fetch: flaky, retry: { base_ms: 1, cap_ms: 2 } });
    await dest.send(await dest.describe(), [file('put', 'a.txt', 'x')], KEEP); // the first session is in use now
    expireNext = true;
    await dest.send(await dest.describe(), [file('put', 'b.txt', 'y')], KEEP);
    assert.equal(fake.sessions(), 2);
    assert.equal(fake.commits.length, 2);
  });

  it('writes nothing and commits nothing when the content is already there (P6.4 D6)', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const table = await dest.describe();
    await dest.send(table, [file('put', 'a.txt', 'same')], KEEP);
    const puts = fake.puts();
    const again = await dest.send(table, [file('put', 'a.txt', 'same')], KEEP);
    assert.equal(fake.puts(), puts, 'no second put');
    assert.equal(fake.commits.length, 1, 'no second commit');
    assert.equal(again.key_exists, 1);
  });

  it('writes a changed file conditional on the checksum it read', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const table = await dest.describe();
    await dest.send(table, [file('put', 'a.txt', 'v1')], KEEP);
    await dest.send(table, [file('put', 'a.txt', 'v2')], KEEP);
    assert.equal(fake.objects.get('a.txt')?.toString(), 'v2');
    const last = fake.calls.filter((c) => c.route === 'put').at(-1);
    assert.equal(last?.headers['If-Match'], md5('v1'));
    assert.equal(fake.commits.length, 2);
  });

  it('a batch that changes nothing makes no commit (P6.4 L1)', async () => {
    const fake = fakeRift();
    const sent = await open(fake).send(await open(fake).describe(), [], KEEP);
    assert.deepEqual(sent, { sent: 0, key_exists: 0, rejected: [] });
    assert.equal(fake.commits.length, 0);
  });
});

describe('keep and mirror removals (P6.4 D7, Q11)', () => {
  it('keep (append_dedup) leaves a file that left Drive on the branch', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const table = await dest.describe();
    await dest.send(table, [file('put', 'gone.txt', 'x')], KEEP);
    await dest.send(table, [file('remove', 'gone.txt')], KEEP);
    assert.equal(fake.objects.has('gone.txt'), true);
    assert.equal(fake.calls.some((c) => c.method === 'DELETE'), false);
  });

  it('mirror (overwrite) removes the path, conditional on the checksum it read', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const table = await dest.describe();
    await dest.send(table, [file('put', 'gone.txt', 'x')], KEEP);
    await dest.send(table, [file('remove', 'gone.txt')], MIRROR);
    assert.equal(fake.objects.has('gone.txt'), false);
    assert.equal(fake.calls.find((c) => c.method === 'DELETE')?.headers['If-Match'], md5('x'));
  });

  it('a move\'s old path is removed even under keep, and does not count toward the cap', async () => {
    const fake = fakeRift();
    const dest = open(fake, { max_removes_per_batch: 0 });
    const table = await dest.describe();
    await dest.send(table, [file('put', 'old.txt', 'x')], KEEP);
    await dest.send(table, [file('remove', 'old.txt', '', 'old.txt', true), file('put', 'new.txt', 'x', 'new.txt')], KEEP);
    assert.equal(fake.objects.has('old.txt'), false);
    assert.equal(fake.objects.has('new.txt'), true);
  });

  it('a removal of a path that is already absent is done, not an error (P6.4 L2)', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const sent = await dest.send(await dest.describe(), [file('remove', 'never.txt')], MIRROR);
    assert.equal(sent.rejected.length, 0);
    assert.equal(fake.commits.length, 0);
  });

  it('a mirror that would remove more than max_removes_per_batch fails before any delete (P6.4 D7)', async () => {
    const fake = fakeRift();
    const dest = open(fake, { max_removes_per_batch: 1 });
    const table = await dest.describe();
    await dest.send(table, [file('put', 'a', 'a'), file('put', 'b', 'b'), file('put', 'c', 'c')], KEEP);
    const err = await dest
      .send(table, [file('remove', 'a'), file('remove', 'b')], MIRROR)
      .then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof OrbitError);
    assert.equal(err.details?.class, 'removal_cap');
    assert.equal(fake.calls.some((c) => c.method === 'DELETE'), false);
  });
});

describe('conditional writes and their failures (P6.4 D4, D8)', () => {
  it('a precondition refused once is read again and written once more', async () => {
    let raced = false;
    const fake = fakeRift((path, objects) => {
      if (path === 'race.txt' && !raced) {
        raced = true;
        objects.set(path, Buffer.from('someone else'));
      }
    });
    const dest = open(fake);
    const sent = await dest.send(await dest.describe(), [file('put', 'race.txt', 'mine')], KEEP);
    assert.equal(sent.sent, 1);
    assert.equal(fake.objects.get('race.txt')?.toString(), 'mine');
  });

  it('a path that changes under every attempt is a rejected file, class outcome_unknown, and no commit for it', async () => {
    const fake = fakeRift((path, objects) => objects.set(path, Buffer.from(`moved ${Math.random()}`)));
    const dest = open(fake);
    const sent = await dest.send(await dest.describe(), [file('put', 'busy.txt', 'mine')], KEEP);
    assert.equal(sent.sent, 0);
    assert.deepEqual(sent.rejected.map((r) => r.reason), ['outcome_unknown']);
    assert.equal(fake.commits.length, 0);
  });

  it('a file over max_file_bytes is rejected, and nothing is sent for it', async () => {
    const fake = fakeRift();
    const dest = open(fake, { max_file_bytes: 4 });
    const sent = await dest.send(await dest.describe(), [file('put', 'big.txt', 'too big')], KEEP);
    assert.deepEqual(sent.rejected.map((r) => r.reason), ['too_large']);
    assert.equal(fake.puts(), 0);
  });

  it('two files that want one path in one batch: the second is placed under a tagged name, and both are kept', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    await dest.send(await dest.describe(), [file('put', 'Report.txt', 'one', 'id-1'), file('put', 'report.txt', 'two', 'id-2')], KEEP);
    assert.equal(fake.objects.size, 2);
    assert.equal(fake.objects.get('Report.txt')?.toString(), 'one');
    const other = [...fake.objects.keys()].find((k) => k !== 'Report.txt');
    assert.match(other ?? '', /^report-[0-9a-f]{8}\.txt$/);
  });

  it('a transient failure on the way is retried, and the batch still commits', async () => {
    const fake = fakeRift();
    let failed = false;
    const flaky = (async (url: string | URL, init?: RequestInit) => {
      if (!failed && String(url).includes('/stat')) {
        failed = true;
        return new Response('{}', { status: 503 });
      }
      return fake.fetch(url, init);
    }) as typeof fetch;
    const dest = openRift(settingsWith(), env, { fetch: flaky, retry: { base_ms: 1, cap_ms: 2 } });
    await dest.send(await dest.describe(), [file('put', 'a.txt', 'x')], KEEP);
    assert.equal(fake.commits.length, 1);
  });

  it('a refused key is class auth, and the message does not carry the key', async () => {
    const refused = (async () => new Response(JSON.stringify({ code: 'unauthorized', message: 'key expired' }), { status: 401 })) as typeof fetch;
    const dest = openRift(settingsWith(), env, { fetch: refused, retry: { base_ms: 1, cap_ms: 2 } });
    const err = await dest.send(await dest.describe(), [file('put', 'a.txt', 'x')], KEEP).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof OrbitError);
    assert.equal(err.details?.class, 'auth');
    assert.doesNotMatch(err.message, /rift-secret-key-123/);
  });

  it('a commit message over Rift\'s 2,000 characters is refused before the commit is made', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const huge = { cursor: 'x'.repeat(2_000) };
    const err = await dest
      .send(await dest.describe(), [file('put', 'a.txt', 'x')], { sync_mode: 'append_dedup', cursor_after: huge })
      .then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof OrbitError);
    assert.match(err.message, /does not fit in a commit message/);
    assert.equal(fake.commits.length, 0);
  });

  it('a row reaching the file destination is an internal error: the catalog check should have stopped it', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const row = { row: { id: 1 }, source_ref: 'row:1' } as unknown as FileItem;
    const err = await dest.send(await dest.describe(), [row], KEEP).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof OrbitError);
    assert.equal(err.where, 'internal');
  });
});

describe('the dry run and the keys (P3.1 D2, P6.4 D8)', () => {
  it('a dry run plans one commit for the batch and touches no branch', async () => {
    const fake = fakeRift();
    const dest = open(fake);
    const plan = dest.plan(await dest.describe(), [file('put', 'a.txt', 'x'), file('put', 'b.txt', 'y')], 'append_dedup');
    assert.equal(plan.requests.length, 1);
    assert.equal(plan.requests[0]?.length, 2);
    assert.equal(fake.calls.length, 0);
  });

  it('a key named by file is read from that file, and a missing file is a config error that names the path only', () => {
    const keyFile = join(dir, 'rift.key');
    writeFileSync(keyFile, 'file-key-value\n');
    const fake = fakeRift();
    const good = openRift(settingsWith({ key_env: undefined, key_file: keyFile }), {}, { fetch: fake.fetch });
    assert.ok(good);
    const missing = join(dir, 'nope.key');
    assert.throws(
      () => openRift(settingsWith({ key_env: undefined, key_file: missing }), {}, {}),
      (e: unknown) => e instanceof OrbitError && e.where === 'config' && e.message.includes(missing),
    );
  });

  it('a key named by an unset variable is a config error at open, before any request', () => {
    assert.throws(() => openRift(settingsWith(), {}, {}), (e: unknown) => e instanceof OrbitError && e.where === 'config');
  });
});

describe('a Rift target in a job file (P7.1 D1, P7.2 D5)', () => {
  // A source that offers one collection of rows, as a Postgres table does. It is never read: the check stops first.
  const rowsSource: Source = {
    catalog: () => [sourceCollection.parse({ name: 'orders', default_primary_key: ['id'] })],
    async *batches() {},
  };

  it('a rows job cannot feed a Rift target: check exits 2 by the catalog rule, before any request', async () => {
    writeFileSync(
      join(dir, 'orbit.config.yaml'),
      `jobs:\n  - name: orders\n    source: { type: postgres, table: public.orders, key: [id] }\n` +
        `    target: { type: rift, base_url: "https://rift.example", space: orbit, branch: "agent/orbit/orders", key_env: RIFT_KEY }\n`,
    );
    const events: Record<string, unknown>[] = [];
    let requests = 0;
    const code = await main(['check'], {
      env: { ORBIT_CONFIG: join(dir, 'orbit.config.yaml'), ORBIT_STATE_DIR: join(dir, 'state'), SOURCE_DATABASE_URL: 'postgres://x', ...env },
      log: (e) => void events.push(e),
      fetch: (async () => {
        requests++;
        return new Response('{}', { status: 500 });
      }) as typeof fetch,
      openSource: () => rowsSource,
    });
    assert.equal(code, 2);
    assert.match(String(events.find((e) => e.event === 'check')?.reason), /'orders' is records; the destination accepts files/);
    assert.equal(requests, 0);
  });
});

describe('a collection may name its own prefix (P7.2 D4, P7.3 D3)', () => {
  it('writes under the collection\'s prefix, not the job\'s', async () => {
    const fake = fakeRift();
    const dest = open(fake, { path_prefix: 'job/default' }, 'collection/override');
    await dest.send(await dest.describe(), [file('put', 'a.txt', 'x')], KEEP);
    assert.equal(fake.objects.has('collection/override/a.txt'), true);
  });
});
