import { parseArgs } from 'node:util';
import { loadConfig, loadSettings, requireEnv, type Env, type Job } from './config.ts';
import { OrbitError, toOrbitError } from './error.ts';
import { checkJob, resetJob, runJob, type Ctx, type Log, type RunOpts } from './jobs.ts';
import { floorWarnings } from './schedule.ts';
import { realClock, serve, type Clock } from './serve.ts';
import { openSource } from './source.ts';
import { acquireServeLock } from './state.ts';

// Each command's arguments are written once here; the usage line is built from them.
const usages = {
  run: '[--dry-run] [JOB...]',
  check: '[JOB...]',
  reset: 'JOB --yes',
  serve: '[JOB...]',
} as const;
type Command = keyof typeof usages;
const USAGE = `usage: ${(Object.keys(usages) as Command[]).map((c) => `orbit ${c} ${usages[c]}`).join(' | ')}`;

const flags = { yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' } } as const;
const perJob: Record<Exclude<Command, 'serve'>, (job: Job, ctx: Ctx, opts: RunOpts) => Promise<number>> = {
  run: runJob,
  check: checkJob,
  reset: resetJob,
};

export interface Deps {
  env?: Env;
  log?: Log;
  openSource?: Ctx['openSource'];
  fetch?: typeof fetch;
  retry?: Ctx['retry'];
  // serve only. `stop` is the shutdown request (P5.2 wires the signals to it); the rest are test seams.
  stop?: AbortSignal;
  clock?: Clock;
  random?: () => number;
}

const stdout: Log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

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
    const { jobs, timezone } = loadConfig(settings.configPath);
    const unknown = wanted.filter((n) => !jobs.some((j) => j.name === n));
    if (unknown.length) throw new OrbitError('config', `unknown job(s): ${unknown.join(', ')}`);
    const selected: Job[] = wanted.length ? jobs.filter((j) => wanted.includes(j.name)) : jobs;

    // Validate everything before touching a source, Cosmos or the state dir.
    if (command !== 'reset') selected.forEach((j) => requireEnv(j, env));

    const ctx: Ctx = {
      env,
      log,
      stateDir: settings.stateDir,
      openSource: deps.openSource ?? openSource,
      fetch: deps.fetch,
      retry: deps.retry,
    };
    if (command === 'check' || command === 'serve') {
      for (const w of floorWarnings(selected, timezone)) log({ event: 'warning', ...w });
    }

    if (command === 'serve') {
      // A named manual job is skipped with one line, not an error (P5.1 D1).
      for (const job of selected) {
        if (job.cadence === null && wanted.includes(job.name)) log({ event: 'skipped', job: job.name, reason: 'manual' });
      }
      const release = acquireServeLock(ctx.stateDir);
      try {
        await serve(selected, ctx, {
          timezone,
          stop: deps.stop ?? new AbortController().signal, // never aborts until P5.2 adds the signal handling
          clock: deps.clock ?? realClock,
          random: deps.random,
        });
      } finally {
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
