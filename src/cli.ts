import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { startConnect, Outbox } from './connect.ts';
import { loadConfig, loadSettings, requireEnv, type Env, type Job } from './config.ts';
import { openDestination } from './destination.ts';
import { OrbitError, toOrbitError } from './error.ts';
import { accountReport, consent, refreshIdle, type GrantDeps } from './grant.ts';
import { checkJob, discoverJob, resetJob, runJob, type Ctx, type Log, type RunOpts } from './jobs.ts';
import { floorWarnings } from './schedule.ts';
import { realClock, serve, type Clock } from './serve.ts';
import { openSource } from './source.ts';
import { acquireServeLock } from './state.ts';
import { credentialsFile, resolveTarget } from './client.ts';
import { runApi, runMigrate } from './service_main.ts';
import { API_ONLY, API_OR_FILE, serviceCommand, type Flags } from './service_cli.ts';
import { runWorker } from './worker.ts';

// Each command's arguments are written once here; the usage line is built from them. The API commands (P8.3) are listed too.
const usages = {
  discover: '[JOB...] [--local]',
  run: '[--dry-run] [JOB...] | JOB [--wait]',
  check: '[JOB...] [--local]',
  reset: 'JOB --yes',
  serve: '[JOB...]',
  auth: 'INTEGRATION',
  api: '',
  worker: '',
  migrate: '[--bootstrap-tenant NAME]',
  login: '--url URL < key',
  apply: '-f FILE... [--dry-run]',
  get: 'KIND [NAME] [-o yaml]',
  delete: 'KIND NAME --yes',
  secret: 'set NAME (--from-env VAR | --from-file FILE | --stdin)',
  logs: 'RUN|JOB [--follow]',
} as const;
type Command = keyof typeof usages;
const USAGE = `usage: ${(Object.keys(usages) as Command[]).map((c) => `orbit ${c} ${usages[c]}`.trim()).join(' | ')}`;

const flags = {
  yes: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'bootstrap-tenant': { type: 'string' },
  local: { type: 'boolean' },
  wait: { type: 'boolean' },
  follow: { type: 'boolean' },
  file: { type: 'string', short: 'f', multiple: true },
  output: { type: 'string', short: 'o' },
  url: { type: 'string' },
  'from-env': { type: 'string' },
  'from-file': { type: 'string' },
  stdin: { type: 'boolean' },
} as const;
// The file-mode commands that have no API route yet: with credentials they say so, and --local runs them.
const FILE_ONLY: Command[] = ['check', 'discover'];
const perJob: Record<'discover' | 'run' | 'check' | 'reset', (job: Job, ctx: Ctx, opts: RunOpts) => Promise<number>> = {
  discover: discoverJob,
  run: async (job, ctx, opts) => (await runJob(job, ctx, opts)).exit,
  check: checkJob,
  reset: resetJob,
};

export interface Deps {
  env?: Env;
  log?: Log;
  openSource?: Ctx['openSource'];
  openDestination?: Ctx['openDestination'];
  fetch?: typeof fetch;
  retry?: Ctx['retry'];
  // auth only: the browser opener (a test seam; the default is the system browser).
  openUrl?: (url: string) => void;
  // serve only. `stop` is the shutdown request (P5.2 wires the signals to it); the rest are test seams.
  stop?: AbortSignal;
  clock?: Clock;
  random?: () => number;
  // The API commands' plain-text output and their stdin and pauses (P8.3). Test seams; the defaults are the process's own.
  out?: (text: string) => void;
  err?: (text: string) => void;
  stdin?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const stdout: Log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
const readStdin = async (): Promise<string> => {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
};

// The system browser, when there is one (P6.6 D2). The URL is printed too, so a headless host can be driven by hand.
const openBrowser = (url: string): void => {
  const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // no opener here: the printed URL is the way in
  child.unref();
};

// Returns the process exit code: 0 done, 1 run failed, 2 bad config/usage, 3 already running.
// With several jobs, the first job that does not exit 0 sets the code (P3.1 D4).
export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const { env = process.env, log = stdout } = deps;
  const out = deps.out ?? ((text: string) => void process.stdout.write(text));
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const stop = deps.stop ?? new AbortController().signal; // a shutdown request (P5.2 D3, P8.6 D6)
  try {
    let args;
    try {
      args = parseArgs({ args: argv, allowPositionals: true, options: flags });
    } catch {
      throw new OrbitError('config', USAGE);
    }
    const [word, ...wanted] = args.positionals;
    if (!word || !Object.hasOwn(usages, word)) throw new OrbitError('config', USAGE);
    const command = word as Command;

    if (command === 'reset') {
      if (wanted.length !== 1 || !args.values.yes) {
        throw new OrbitError('config', 'reset deletes a job\'s state. usage: orbit reset JOB --yes');
      }
    }
    const dryRun = args.values['dry-run'] === true;
    if (dryRun && command !== 'run' && command !== 'apply') throw new OrbitError('config', '--dry-run applies to orbit run and orbit apply only');

    // The service commands read the environment, not a job file (P8.2, P8.1 D6): they run before the config is loaded.
    if (command === 'api' || command === 'migrate' || command === 'worker') {
      if (wanted.length > 0) throw new OrbitError('config', USAGE);
      if (command === 'api') return await runApi(env, log, stop);
      if (command === 'worker') return await runWorker(env, { log, stop, fetch: deps.fetch, openSource: deps.openSource, openDestination: deps.openDestination });
      return await runMigrate(env, args.values['bootstrap-tenant'], log);
    }

    // P8.3 D1: the API commands. `run` and `reset` take the API when there are credentials; --local forces the file. Every command
    // that has a choice says which mode it used, so a file-mode run is never taken for an API run.
    // Only the commands with an API mode look at the credentials: a broken login file cannot change `serve` or `auth`.
    const apiAware = API_ONLY.includes(command) || API_OR_FILE.includes(command) || FILE_ONLY.includes(command);
    const target = apiAware && args.values.local !== true ? resolveTarget(env, credentialsFile(env)) : undefined;
    const local = args.values.local === true;
    if (API_ONLY.includes(command) || (target && API_OR_FILE.includes(command))) {
      if (local && API_ONLY.includes(command)) throw new OrbitError('config', `orbit ${command} needs the API: --local does not apply`);
      if (target) err(`mode: api ${target.url}\n`);
      const ctx = {
        target,
        credentials: credentialsFile(env),
        env,
        fetch: deps.fetch ?? fetch,
        out,
        stdin: deps.stdin ?? readStdin,
        sleep: deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))),
      };
      return await serviceCommand(command, wanted, args.values as Flags, ctx);
    }
    if (target && FILE_ONLY.includes(command)) throw new OrbitError('config', `orbit ${command} has no API route yet: run it with --local`);
    if (API_OR_FILE.includes(command) || FILE_ONLY.includes(command)) log({ event: 'mode', mode: 'file' });

    const settings = loadSettings(env);
    const { jobs, timezone, integrations, connect } = loadConfig(settings.configPath);
    // The seams a run shares: the state dir, the integrations, the log, the shutdown signal (P5.2) and the test hooks.
    // P6.8 D7: a hosted account's status change is queued here; the connect listener, when it runs, sends it.
    const outbox = new Outbox();
    const grantDeps: GrantDeps = {
      env,
      stateDir: settings.stateDir,
      integrations,
      log,
      stop,
      fetch: deps.fetch,
      retry: deps.retry,
      notify: (change) => outbox.add(change),
    };

    if (command === 'auth') {
      const [name, ...extra] = wanted;
      if (name === undefined || extra.length > 0 || integrations[name] === undefined) {
        const known = Object.keys(integrations).join(', ') || 'none configured';
        throw new OrbitError('config', `usage: orbit auth INTEGRATION (one of: ${known})`);
      }
      await consent(name, { ...grantDeps, openUrl: deps.openUrl ?? openBrowser });
      return 0;
    }

    const unknown = wanted.filter((n) => !jobs.some((j) => j.name === n));
    if (unknown.length) throw new OrbitError('config', `unknown job(s): ${unknown.join(', ')}`);
    const selected: Job[] = wanted.length ? jobs.filter((j) => wanted.includes(j.name)) : jobs;

    // Validate everything before touching a source, a destination or the state dir.
    if (command !== 'reset') selected.forEach((j) => requireEnv(j, env));

    const ctx: Ctx = {
      env,
      log,
      stateDir: settings.stateDir,
      openSource: deps.openSource ?? openSource,
      sourceOpts: grantDeps,
      openDestination: deps.openDestination ?? openDestination,
      fetch: deps.fetch,
      retry: deps.retry,
      stop,
    };
    if (command === 'check' || command === 'serve') {
      for (const w of floorWarnings(selected, timezone)) log({ event: 'warning', ...w });
      // The accounts the jobs read with: each one's state, with no token and no label (P6.6 D7, D10).
      const accounts = [...new Set(selected.flatMap((j) => ('account' in j.source && j.source.account !== undefined ? [j.source.account] : [])))];
      if (accounts.length > 0) for (const line of accountReport(accounts, grantDeps)) log(line);
    }

    if (command === 'serve') {
      // A named manual job is skipped with one line, not an error (P5.1 D1).
      for (const job of selected) {
        if (job.cadence === null && wanted.includes(job.name)) log({ event: 'skipped', job: job.name, reason: 'manual' });
      }
      const release = acquireServeLock(ctx.stateDir);
      let listener: Awaited<ReturnType<typeof startConnect>> | undefined;
      try {
        // P6.8 D1: the connect listener runs only when the config names one; it never stops the jobs (P6.8 L5).
        if (connect !== undefined) {
          listener = await startConnect(connect, { env, stateDir: settings.stateDir, integrations, outbox, log, stop, fetch: deps.fetch });
          log({ event: 'connect', listening: `${connect.bind}:${listener.port}` });
        }
        await serve(selected, ctx, {
          timezone,
          stop, // never aborts until P5.2 adds the signal handling
          clock: deps.clock ?? realClock,
          random: deps.random,
          // P6.6 D5: the daily check, when an integration is configured.
          accounts: Object.keys(integrations).length > 0 ? () => refreshIdle(grantDeps) : undefined,
        });
      } finally {
        await listener?.close();
        release();
      }
      return 0;
    }

    // Every job runs, even after one fails (P3.1 D4); the code is the first non-zero one.
    const codes: number[] = [];
    for (const job of selected) codes.push(await perJob[command as keyof typeof perJob](job, ctx, { dryRun }));
    return codes.find((c) => c !== 0) ?? 0;
  } catch (e) {
    const err = toOrbitError(e);
    log({ event: 'failed', where: err.where, error: err.message });
    return err.exit;
  }
}
