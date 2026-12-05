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

// Each command's arguments are written once here; the usage line is built from them.
const usages = {
  discover: '[JOB...]',
  run: '[--dry-run] [JOB...]',
  check: '[JOB...]',
  reset: 'JOB --yes',
  serve: '[JOB...]',
  auth: 'INTEGRATION',
} as const;
type Command = keyof typeof usages;
const USAGE = `usage: ${(Object.keys(usages) as Command[]).map((c) => `orbit ${c} ${usages[c]}`).join(' | ')}`;

const flags = { yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' } } as const;
const perJob: Record<Exclude<Command, 'serve' | 'auth'>, (job: Job, ctx: Ctx, opts: RunOpts) => Promise<number>> = {
  discover: discoverJob,
  run: runJob,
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
}

const stdout: Log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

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
    if (dryRun && command !== 'run') throw new OrbitError('config', '--dry-run applies to orbit run only');

    const settings = loadSettings(env);
    const { jobs, timezone, integrations, connect } = loadConfig(settings.configPath);
    // The seams a run shares: the state dir, the integrations, the log, the shutdown signal (P5.2) and the test hooks.
    const stop = deps.stop ?? new AbortController().signal;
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
    for (const job of selected) codes.push(await perJob[command](job, ctx, { dryRun }));
    return codes.find((c) => c !== 0) ?? 0;
  } catch (e) {
    const err = toOrbitError(e);
    log({ event: 'failed', where: err.where, error: err.message });
    return err.exit;
  }
}
