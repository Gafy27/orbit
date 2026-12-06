import { readFileSync } from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';
import { z } from 'zod';
import { call, target as targetSchema, writeCredentials, type Target } from './client.ts';
import { OrbitError } from './error.ts';
import { readDocuments, RESOURCES } from './manifest.ts';
import { identifier, RUN_FINAL } from './service_schema.ts';

// P8.3 D1. The commands that talk to the API. Each one is a handler in one table; cli.ts decides which of them runs.

export interface Ctx {
  target?: Target; // undefined: the command needs the API and fails with the fix
  credentials?: string; // the file `login` writes
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  out: (text: string) => void;
  stdin: () => Promise<string>;
  sleep: (ms: number) => Promise<void>;
}

export interface Flags {
  file?: string[];
  'dry-run'?: boolean;
  yes?: boolean;
  wait?: boolean;
  follow?: boolean;
  output?: string;
  url?: string;
  'from-env'?: string;
  'from-file'?: string;
  stdin?: boolean;
}

const POLL_MS = 2_000; // P8.3 D1: `logs --follow` and `run --wait` poll this often
const WAIT_MS = 10 * 60_000; // `run --wait` gives up after this, and says so
const GETTABLE = [...RESOURCES, 'runs', 'secrets'];
const DELETABLE = [...RESOURCES, 'secrets'];
const FAILED = RUN_FINAL.filter((s) => s !== 'succeeded');

const uuid = z.uuid();
const runRow = z.object({ id: z.string(), job_name: z.string(), status: z.string() });
const runList = z.object({ items: z.array(runRow) });
const eventList = z.object({ items: z.array(z.object({ seq: z.number(), event: z.unknown() })) });
const documentItem = z.object({ kind: z.string(), name: z.string() });
const planReply = z.object({
  dry_run: z.boolean(),
  results: z.array(
    z.object({
      kind: z.string(),
      name: z.string(),
      action: z.enum(['create', 'update', 'unchanged']),
      changes: z.array(z.object({ path: z.string(), from: z.unknown(), to: z.unknown() })).optional(),
    }),
  ),
});

const enc = encodeURIComponent;
const config = (message: string) => new OrbitError('config', message);
const api = (ctx: Ctx): Target => {
  if (!ctx.target) throw config('this command needs the API: run orbit login --url URL, or set ORBIT_API_KEY');
  return ctx.target;
};

// Reads a file's YAML documents, skipping empty ones. A file that does not parse names the file.
function documentsIn(file: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw config(`cannot read ${file}: ${(e as Error).message}`);
  }
  return parseAllDocuments(text).flatMap((d) => {
    if (d.errors.length > 0) throw config(`${file}: ${d.errors[0]?.message ?? 'not valid YAML'}`);
    const value = d.toJS();
    return value === null || value === undefined ? [] : [value];
  });
}

const SHOW = (v: unknown) => (v === undefined ? '(unset)' : JSON.stringify(v));

function planText(r: z.infer<typeof planReply>): string {
  const lines = r.results.flatMap((x) => [
    `${x.action.padEnd(9)} ${x.kind.padEnd(11)} ${x.name}`,
    ...(x.changes ?? []).map((c) => `          ${c.path}: ${SHOW(c.from)} -> ${SHOW(c.to)}`),
  ]);
  const count = (action: string) => r.results.filter((x) => x.action === action).length;
  const totals = `${count('create')} to create, ${count('update')} to update, ${count('unchanged')} unchanged`;
  return `${lines.join('\n')}\n${r.dry_run ? 'dry run, nothing written' : 'applied'}: ${totals}\n`;
}

// Polls `check` until it has a value, or gives up after WAIT_MS.
async function until<T>(ctx: Ctx, what: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new OrbitError('internal', `${what}: nothing after ${WAIT_MS / 60_000} minutes`);
    await ctx.sleep(POLL_MS);
  }
}

async function runsOf(t: Target, ctx: Ctx, job: string, limit = 50) {
  return runList.parse(await call(t, ctx.fetch, 'GET', '/v1/runs', { query: { job, limit } })).items;
}

// Prints a run's events in order, from the first. With `follow`, keeps going until the run is final and its events are drained.
// The status is read before the events, so a final status never comes with events still to be written.
async function printRun(t: Target, ctx: Ctx, runId: string, follow: boolean): Promise<string> {
  let after = 0;
  for (;;) {
    const status = runRow.parse(await call(t, ctx.fetch, 'GET', `/v1/runs/${enc(runId)}`)).status;
    const { items } = eventList.parse(await call(t, ctx.fetch, 'GET', `/v1/runs/${enc(runId)}/events`, { query: { after, limit: 200 } }));
    for (const e of items) {
      ctx.out(`${JSON.stringify(e.event)}\n`);
      after = e.seq;
    }
    if (items.length > 0) continue;
    if (!follow || (RUN_FINAL as readonly string[]).includes(status)) return status;
    await ctx.sleep(POLL_MS);
  }
}

const exitFor = (status: string): number => (FAILED.includes(status as (typeof FAILED)[number]) ? 1 : 0);

// ---- the commands

async function login(_w: string[], f: Flags, ctx: Ctx): Promise<void> {
  if (f.url === undefined) throw config("usage: printf '%s' \"$KEY\" | orbit login --url URL");
  const parsed = targetSchema.safeParse({ url: f.url, key: (await ctx.stdin()).trim() });
  if (!parsed.success) throw config(`orbit login: ${z.prettifyError(parsed.error)}`);
  // The key is checked before it is stored: a key the API refuses is never written down.
  await call(parsed.data, ctx.fetch, 'GET', '/v1/jobs', { query: { limit: 1 } });
  if (!ctx.credentials) throw config('no home directory for the credentials: set HOME or XDG_CONFIG_HOME');
  writeCredentials(ctx.credentials, parsed.data);
  ctx.out(`logged in to ${parsed.data.url}; the key is in ${ctx.credentials} (mode 600)\n`);
}

async function apply(_w: string[], f: Flags, ctx: Ctx): Promise<void> {
  const files = f.file ?? [];
  if (files.length === 0) throw config('usage: orbit apply -f FILE... [--dry-run]');
  // Every document is checked here before anything is sent; the API checks them again.
  const entries = files.flatMap((file) => documentsIn(file).map((raw, i) => ({ file, n: i + 1, raw })));
  const { docs, problems } = readDocuments(
    entries.map((e) => e.raw),
    (i) => `${entries[i]?.file} document ${entries[i]?.n}`,
  );
  if (problems.length > 0) throw config(problems.join('\n'));
  if (docs.length === 0) throw config(`no documents in ${files.join(', ')}`);
  const reply = planReply.parse(
    await call(api(ctx), ctx.fetch, 'POST', '/v1/apply', { query: { dry_run: f['dry-run'] === true }, body: { documents: docs } }),
  );
  ctx.out(planText(reply));
}

async function get(wanted: string[], f: Flags, ctx: Ctx): Promise<void> {
  const [resource, name, ...more] = wanted;
  if (!resource || more.length > 0 || !GETTABLE.includes(resource)) {
    throw config(`usage: orbit get KIND [NAME] [-o yaml]; KIND is one of: ${GETTABLE.join(', ')}`);
  }
  if (f.output !== undefined && f.output !== 'yaml') throw config('-o takes yaml');
  const reply = await call(api(ctx), ctx.fetch, 'GET', `/v1/${resource}${name ? `/${enc(name)}` : ''}`);
  const items = name ? [reply] : z.object({ items: z.array(z.unknown()) }).parse(reply).items;
  if (f.output === 'yaml') {
    ctx.out(items.map((item) => stringify(item)).join('---\n'));
    return;
  }
  for (const item of items) {
    const doc = documentItem.safeParse(item);
    ctx.out(`${doc.success ? `${doc.data.kind} ${doc.data.name}` : JSON.stringify(item)}\n`);
  }
}

async function remove(wanted: string[], f: Flags, ctx: Ctx): Promise<void> {
  const [resource, name, ...more] = wanted;
  if (!resource || !name || more.length > 0 || !DELETABLE.includes(resource)) {
    throw config(`usage: orbit delete KIND NAME --yes; KIND is one of: ${DELETABLE.join(', ')}`);
  }
  if (f.yes !== true) throw config(`orbit delete removes ${resource} ${name}; add --yes to confirm`);
  await call(api(ctx), ctx.fetch, 'DELETE', `/v1/${resource}/${enc(name)}`);
  ctx.out(`deleted ${resource} ${name}\n`);
}

// P8.4 D2: the value comes from one of three places, never from an argument, so it stays out of shell history.
async function secret(wanted: string[], f: Flags, ctx: Ctx): Promise<void> {
  const [sub, name, ...more] = wanted;
  const sources = [f['from-env'] !== undefined, f['from-file'] !== undefined, f.stdin === true].filter(Boolean).length;
  if (sub !== 'set' || !name || more.length > 0 || sources !== 1) {
    throw config('usage: orbit secret set NAME (--from-env VAR | --from-file FILE | --stdin)');
  }
  const checked = identifier.safeParse(name);
  if (!checked.success) throw config(`secret name: ${z.prettifyError(checked.error)}`);
  let value: string;
  if (f['from-env'] !== undefined) {
    const v = ctx.env[f['from-env']];
    if (v === undefined) throw config(`environment variable ${f['from-env']} is not set`);
    value = v;
  } else if (f['from-file'] !== undefined) {
    try {
      value = readFileSync(f['from-file'], 'utf8');
    } catch (e) {
      throw config(`cannot read ${f['from-file']}: ${(e as Error).message}`);
    }
  } else {
    value = await ctx.stdin();
  }
  value = value.replace(/\r?\n$/, ''); // the newline a file or a pipe ends with is not part of the secret
  if (value === '') throw config('the secret is empty');
  await call(api(ctx), ctx.fetch, 'PUT', `/v1/secrets/${enc(name)}`, { body: { value } });
  ctx.out(`secret ${name} set; its value is not shown\n`);
}

async function run(wanted: string[], f: Flags, ctx: Ctx): Promise<number> {
  const [job, ...more] = wanted;
  if (!job || more.length > 0) throw config('usage: orbit run JOB [--wait]');
  const t = api(ctx);
  // With --wait, the runs before the request are remembered, so the run it starts is the one that is new.
  const before = f.wait ? (await runsOf(t, ctx, job)).map((r) => r.id) : [];
  await call(t, ctx.fetch, 'POST', `/v1/jobs/${enc(job)}/runs`);
  ctx.out(`queued ${job}\n`);
  if (!f.wait) return 0;
  const started = await until(ctx, `run ${job}`, async () => (await runsOf(t, ctx, job)).find((r) => !before.includes(r.id)));
  return exitFor(await printRun(t, ctx, started.id, true));
}

async function logs(wanted: string[], f: Flags, ctx: Ctx): Promise<number> {
  const [subject, ...more] = wanted;
  if (!subject || more.length > 0) throw config('usage: orbit logs RUN|JOB [--follow]');
  const t = api(ctx);
  const runId = uuid.safeParse(subject).success ? subject : (await runsOf(t, ctx, subject, 1))[0]?.id;
  if (runId === undefined) throw config(`no runs of ${subject} yet`);
  return exitFor(await printRun(t, ctx, runId, f.follow === true));
}

async function reset(wanted: string[], _f: Flags, ctx: Ctx): Promise<void> {
  const [job] = wanted;
  await call(api(ctx), ctx.fetch, 'POST', `/v1/jobs/${enc(job ?? '')}/reset`);
  ctx.out(`reset ${job}: its checkpoints are gone\n`);
}

// Each command's handler. A handler returns its exit code, or nothing for 0.
const handlers: Record<string, (wanted: string[], f: Flags, ctx: Ctx) => Promise<number | void>> = {
  login,
  apply,
  get,
  delete: remove,
  secret,
  run,
  logs,
  reset,
};

// `run` and `reset` also exist in file mode: with credentials they come here, without them they run the job file (P8.3 D1).
export const API_OR_FILE: readonly string[] = ['run', 'reset'];
export const API_ONLY = Object.keys(handlers).filter((c) => !API_OR_FILE.includes(c));

export async function serviceCommand(command: string, wanted: string[], flags: Flags, ctx: Ctx): Promise<number> {
  const handler = handlers[command];
  if (!handler) throw config(`${command} is not an API command`);
  return (await handler(wanted, flags, ctx)) ?? 0;
}
