import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { type Deps, main } from '../src/cli.ts';
import { controlApi, mintKey } from '../src/control_api.ts';
import { openSecret } from '../src/secrets.ts';
import { jobDoc, memoryStore, start, testRing } from './support/api.ts';

// P8.3 D1, D4 and the secret commands of P8.4. The commands run through main(), against the same API the server runs, with an
// in-memory store. The credentials file is written under a temporary XDG_CONFIG_HOME, never the real home.

const admin = mintKey();
const keys = [{ token: admin.token, row: { id: 'k-admin', tenant_id: 't-acme', hash: admin.hash, scopes: ['admin'] } }];
const closers: { close(): Promise<void> }[] = [];
const dirs: string[] = [];
after(async () => {
  for (const c of closers) await c.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function api() {
  const mem = memoryStore(keys);
  const s = await start(controlApi({ store: mem.store, ready: async () => {}, log: () => {}, ring: testRing }));
  closers.push(s);
  return { ...s, mem };
}

function workdir(): string {
  const d = mkdtempSync(join(tmpdir(), 'orbit-cli-'));
  dirs.push(d);
  return d;
}

interface Run {
  code: number;
  out: string;
  err: string;
  events: Record<string, unknown>[];
}

// Runs main() with the given environment. Output, errors and log events are captured; pauses do not wait.
async function cli(argv: string[], env: Record<string, string | undefined>, extra: Partial<Deps> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const events: Record<string, unknown>[] = [];
  const code = await main(argv, {
    env,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    log: (e) => void events.push(e),
    sleep: async () => {},
    ...extra,
  });
  return { code, out: out.join(''), err: err.join(''), events };
}

const apiEnv = (base: string, xdg: string) => ({ ORBIT_API_URL: base, ORBIT_API_KEY: admin.token, XDG_CONFIG_HOME: xdg });
const MANIFEST = `kind: Connection
name: cosmos_prod
role: destination
spec: { type: cosmos, base_url: https://cosmos.example.com, org: acme, token: { secret: cosmos_key } }
---
kind: Job
name: workspaces
spec:
  interval: 30m
  source: { connection: app_db, table: public.workspaces, key: [id] }
  target: { connection: cosmos_prod, table: workspaces }
`;

function manifest(dir: string, text = MANIFEST, name = 'manifest.yaml'): string {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

describe('orbit login (P8.3 D1)', () => {
  it('stores the URL and the key after the API accepts the key, in a file only its owner can read', async () => {
    const a = await api();
    const xdg = workdir();
    const r = await cli(['login', '--url', a.base], { XDG_CONFIG_HOME: xdg }, { stdin: async () => `${admin.token}\n` });
    assert.equal(r.code, 0, r.err);
    const file = join(xdg, 'orbit', 'credentials');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { url: a.base, key: admin.token });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(r.out, /mode 600/);
  });

  it('a key the API refuses is never stored, and the exit code is 2 (a config problem)', async () => {
    const a = await api();
    const xdg = workdir();
    const wrong = `orb_${admin.prefix}_${'A'.repeat(43)}`;
    const r = await cli(['login', '--url', a.base], { XDG_CONFIG_HOME: xdg }, { stdin: async () => wrong });
    assert.equal(r.code, 2);
    assert.equal(r.events.find((e) => e.event === 'failed')?.where, 'config');
    assert.throws(() => statSync(join(xdg, 'orbit', 'credentials')), /ENOENT/);
  });

  it('a URL that is not http or https is refused before anything is sent', async () => {
    const r = await cli(['login', '--url', 'ftp://example.com'], { XDG_CONFIG_HOME: workdir() }, { stdin: async () => admin.token });
    assert.equal(r.code, 2);
  });
});

describe('the mode (P8.3 D1)', () => {
  it('with credentials, apply goes to the API and says so; check has no API route and says so too', async () => {
    const a = await api();
    const xdg = workdir();
    const file = manifest(xdg);
    const applied = await cli(['apply', '-f', file], apiEnv(a.base, xdg));
    assert.equal(applied.code, 0, applied.err);
    assert.match(applied.err, new RegExp(`mode: api ${a.base}`));
    const checked = await cli(['check'], apiEnv(a.base, xdg));
    assert.equal(checked.code, 2);
    assert.equal(checked.events.find((e) => e.event === 'failed')?.error, 'orbit check has no API route yet: run it with --local');
  });

  it('with no credentials, an API command is refused and names the fix', async () => {
    const xdg = workdir();
    const r = await cli(['apply', '-f', manifest(xdg)], { XDG_CONFIG_HOME: xdg });
    assert.equal(r.code, 2);
    assert.match(String(r.events.find((e) => e.event === 'failed')?.error), /needs the API: run orbit login/);
  });

  it('--local runs the job file, and the run says it is in file mode', async () => {
    const xdg = workdir();
    const r = await cli(['run', '--local'], { XDG_CONFIG_HOME: xdg, ORBIT_CONFIG: join(xdg, 'missing.yaml') });
    assert.equal(r.code, 2, 'the job file is missing, so the file mode fails as configured');
    assert.deepEqual(r.events[0], { event: 'mode', mode: 'file' });
  });

  it('--local is refused for an API-only command', async () => {
    const xdg = workdir();
    const r = await cli(['apply', '-f', manifest(xdg), '--local'], { XDG_CONFIG_HOME: xdg, ORBIT_API_KEY: admin.token });
    assert.equal(r.code, 2);
  });
});

describe('apply (P8.3 D2, D4)', () => {
  it('creates, then reports the same documents as unchanged, then names the field a change moves', async () => {
    const a = await api();
    const xdg = workdir();
    const env = apiEnv(a.base, xdg);
    const first = await cli(['apply', '-f', manifest(xdg)], env);
    assert.match(first.out, /create\s+Connection\s+cosmos_prod/);
    assert.match(first.out, /create\s+Job\s+workspaces/);
    assert.match(first.out, /applied: 2 to create, 0 to update, 0 unchanged/);

    const again = await cli(['apply', '-f', manifest(xdg)], env);
    assert.match(again.out, /applied: 0 to create, 0 to update, 2 unchanged/);

    const moved = await cli(['apply', '-f', manifest(xdg, MANIFEST.replace('interval: 30m', 'interval: 1h'))], env);
    assert.match(moved.out, /update\s+Job\s+workspaces\n\s+spec\.interval: "30m" -> "1h"/);
  });

  it('--dry-run shows the plan and writes nothing', async () => {
    const a = await api();
    const xdg = workdir();
    const r = await cli(['apply', '-f', manifest(xdg), '--dry-run'], apiEnv(a.base, xdg));
    assert.equal(r.code, 0);
    assert.match(r.out, /dry run, nothing written: 2 to create/);
    assert.equal(a.mem.docs.size, 0);
  });

  it('an invalid file is refused on this machine, with the file and document named, and nothing is sent', async () => {
    const a = await api();
    const xdg = workdir();
    const bad = manifest(xdg, 'kind: Connection\nname: app_db\nrole: source\nspec: { type: postgres, dsn_env: SOURCE_DATABASE_URL }\n', 'bad.yaml');
    const r = await cli(['apply', '-f', bad], apiEnv(a.base, xdg));
    assert.equal(r.code, 2);
    const error = String(r.events.find((e) => e.event === 'failed')?.error);
    assert.match(error, new RegExp(`${bad} document 1: spec\\.dsn_env`));
    assert.match(error, /dsn: \{ secret: source_database_url \}/);
    assert.equal(a.mem.calls.length, 0, 'no request left the machine');
  });

  it('a file with no documents in it is refused here: an empty list is not a manifest', async () => {
    const xdg = workdir();
    const r = await cli(['apply', '-f', manifest(xdg, '# nothing yet\n', 'empty.yaml')], { XDG_CONFIG_HOME: xdg, ORBIT_API_URL: 'http://127.0.0.1:1', ORBIT_API_KEY: 'k' });
    assert.equal(r.code, 2);
    assert.match(String(r.events.find((e) => e.event === 'failed')?.error), /no documents in .*empty\.yaml/);
  });

  it('a file that is not YAML is a config problem that names the file', async () => {
    const xdg = workdir();
    const file = manifest(xdg, 'kind: Job\n  name: [unclosed\n', 'broken.yaml');
    const r = await cli(['apply', '-f', file], { XDG_CONFIG_HOME: xdg, ORBIT_API_URL: 'http://127.0.0.1:1', ORBIT_API_KEY: 'k' });
    assert.equal(r.code, 2);
    assert.match(String(r.events.find((e) => e.event === 'failed')?.error), /broken\.yaml/);
  });
});

describe('get and export (P8.3 D1)', () => {
  it('lists resources by kind and name, and -o yaml exports a manifest that applies back as unchanged', async () => {
    const a = await api();
    const xdg = workdir();
    const env = apiEnv(a.base, xdg);
    await cli(['apply', '-f', manifest(xdg)], env);

    const listed = await cli(['get', 'jobs'], env);
    assert.equal(listed.out, 'Job workspaces\n');

    const exported = await cli(['get', 'jobs', 'workspaces', '-o', 'yaml'], env);
    assert.equal(exported.code, 0, exported.err);
    const docs = parseAllDocuments(exported.out).map((d) => d.toJS());
    assert.equal(docs.length, 1);
    const back = await cli(['apply', '-f', manifest(xdg, exported.out, 'export.yaml')], env);
    assert.match(back.out, /applied: 0 to create, 0 to update, 1 unchanged/);
  });

  it('an unknown kind is refused with the kinds it takes', async () => {
    const a = await api();
    const r = await cli(['get', 'widgets'], apiEnv(a.base, workdir()));
    assert.equal(r.code, 2);
    assert.match(String(r.events.find((e) => e.event === 'failed')?.error), /jobs, connections, integrations, runs, secrets/);
  });
});

describe('secret set (P8.4 D2, D3)', () => {
  it('--from-env reads the variable on this machine and sends it once; the value is never printed', async () => {
    const a = await api();
    const xdg = workdir();
    const r = await cli(['secret', 'set', 'cosmos_key', '--from-env', 'COSMOS_KEY'], { ...apiEnv(a.base, xdg), COSMOS_KEY: 'hunter2' });
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.includes('hunter2'));
    const row = a.mem.secrets.get('t-acme/cosmos_key');
    assert.equal(openSecret(testRing().all, 't-acme', 'cosmos_key', row?.blob ?? Buffer.alloc(0)), 'hunter2');
  });

  it('--stdin drops the newline a pipe ends with; an empty value is refused', async () => {
    const a = await api();
    const xdg = workdir();
    await cli(['secret', 'set', 'cosmos_key', '--stdin'], apiEnv(a.base, xdg), { stdin: async () => 'abc\n' });
    const row = a.mem.secrets.get('t-acme/cosmos_key');
    assert.equal(openSecret(testRing().all, 't-acme', 'cosmos_key', row?.blob ?? Buffer.alloc(0)), 'abc');
    const empty = await cli(['secret', 'set', 'cosmos_key', '--stdin'], apiEnv(a.base, xdg), { stdin: async () => '\n' });
    assert.equal(empty.code, 2);
  });

  it('exactly one source is required, and the variable must be set', async () => {
    const a = await api();
    const xdg = workdir();
    const none = await cli(['secret', 'set', 'cosmos_key'], apiEnv(a.base, xdg));
    assert.equal(none.code, 2);
    const two = await cli(['secret', 'set', 'cosmos_key', '--stdin', '--from-env', 'X'], apiEnv(a.base, xdg));
    assert.equal(two.code, 2);
    const unset = await cli(['secret', 'set', 'cosmos_key', '--from-env', 'NOT_SET_ANYWHERE'], apiEnv(a.base, xdg));
    assert.equal(unset.code, 2);
    assert.match(String(unset.events.find((e) => e.event === 'failed')?.error), /NOT_SET_ANYWHERE is not set/);
  });

  it('get secrets lists names and times only', async () => {
    const a = await api();
    const xdg = workdir();
    await cli(['secret', 'set', 'cosmos_key', '--stdin'], apiEnv(a.base, xdg), { stdin: async () => 'value-xyz' });
    const r = await cli(['get', 'secrets'], apiEnv(a.base, xdg));
    assert.match(r.out, /cosmos_key/);
    assert.ok(!r.out.includes('value-xyz'));
  });
});

describe('delete, run and logs (P8.3 D1)', () => {
  it('delete needs --yes, and removes the named resource', async () => {
    const a = await api();
    const xdg = workdir();
    const env = apiEnv(a.base, xdg);
    await cli(['apply', '-f', manifest(xdg)], env);
    const refused = await cli(['delete', 'jobs', 'workspaces'], env);
    assert.equal(refused.code, 2);
    assert.equal(a.mem.docs.has('t-acme/jobs/workspaces'), true);
    const done = await cli(['delete', 'jobs', 'workspaces', '--yes'], env);
    assert.equal(done.code, 0, done.err);
    assert.equal(a.mem.docs.has('t-acme/jobs/workspaces'), false);
  });

  it('run queues a job, and run --wait follows the new run to its end', async () => {
    const a = await api();
    const xdg = workdir();
    const env = apiEnv(a.base, xdg);
    a.mem.docs.set('t-acme/jobs/workspaces', jobDoc('workspaces'));

    const queued = await cli(['run', 'workspaces'], env);
    assert.equal(queued.code, 0);
    assert.match(queued.out, /queued workspaces/);

    // The new run appears after the request; its events arrive once, then the run is done.
    const runId = randomUUID();
    const run = { id: runId, job_name: 'workspaces', status: 'succeeded', exit_code: 0, failure_class: null, summary: null, started_at: null, finished_at: null };
    let listed = 0;
    a.mem.store.listRuns = async () => (listed++ === 0 ? [] : [run]);
    a.mem.store.getRun = async () => run;
    let page = 0;
    a.mem.store.runEvents = async () => (page++ === 0 ? [{ seq: 1, event: { event: 'batch', rows: 2 } }] : []);
    const waited = await cli(['run', 'workspaces', '--wait'], env);
    assert.equal(waited.code, 0, waited.err);
    assert.match(waited.out, /"event":"batch"/);
  });

  it('logs prints a run by id, and a job by its latest run; a job with no runs says so', async () => {
    const a = await api();
    const xdg = workdir();
    const env = apiEnv(a.base, xdg);
    const runId = randomUUID();
    const run = { id: runId, job_name: 'workspaces', status: 'failed', exit_code: 1, failure_class: 'destination', summary: null, started_at: null, finished_at: null };
    a.mem.store.listRuns = async () => [run];
    a.mem.store.getRun = async () => run;
    let page = 0;
    a.mem.store.runEvents = async () => (page++ === 0 ? [{ seq: 1, event: { event: 'reject', id: 'r9' } }] : []);
    const byJob = await cli(['logs', 'workspaces'], env);
    assert.equal(byJob.code, 1, 'a failed run is exit 1');
    assert.match(byJob.out, /"event":"reject"/);

    a.mem.store.listRuns = async () => [];
    const none = await cli(['logs', 'other'], env);
    assert.equal(none.code, 2);
    assert.match(String(none.events.find((e) => e.event === 'failed')?.error), /no runs of other yet/);
  });

  it('reset needs --yes and goes to the API when there are credentials', async () => {
    const a = await api();
    const xdg = workdir();
    a.mem.docs.set('t-acme/jobs/workspaces', jobDoc('workspaces'));
    const r = await cli(['reset', 'workspaces', '--yes'], apiEnv(a.base, xdg));
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /mode: api/);
  });
});

