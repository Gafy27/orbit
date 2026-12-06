import { readFileSync } from 'node:fs';
import { Cron } from 'croner';
import { parse } from 'yaml';
import { z } from 'zod';
import { connectSchema } from './connect.ts';
import { configuredCollection } from './contract.ts';
import { targetSchema } from './destination.ts';
import { OrbitError } from './error.ts';
import { integrationName, integrationSchema } from './providers.ts';
import { SERVE_NAME } from './state.ts';
import { SOURCES, type SourceConnector, sourceSchema } from './source.ts';

export type Env = Record<string, string | undefined>;

// The job file holds no secrets: only the *names* of environment variables (D3). Each connector checks its own keys;
// `source` and `target` are unions built from the connector registries (source.ts, destination.ts), so this file
// names no connector (P7.1 D2).
const name = z.string().min(1);

// ---- schedules (P5.1 D2, D6, D7) -------------------------------------------

// A whole number and a unit: 30s, 5m, 1h, 1d. This table is the only place the units are spelled out.
const UNIT_SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400 } as const;
const MIN_INTERVAL_SECONDS = 1; // the floor every source shares: below it serve would busy-loop (P5.1 D7)
export const duration = z
  .string()
  .regex(new RegExp(`^\\d+[${Object.keys(UNIT_SECONDS).join('')}]$`), 'a duration such as 30s, 5m, 1h or 1d')
  .transform((s) => Number(s.slice(0, -1)) * UNIT_SECONDS[s.slice(-1) as keyof typeof UNIT_SECONDS])
  .refine((seconds) => seconds >= MIN_INTERVAL_SECONDS, `at least ${MIN_INTERVAL_SECONDS}s`);

// Five fields: minute, hour, day of month, month, day of week. croner does the parsing.
const isCron = (expression: string): boolean => {
  try {
    void new Cron(expression, { paused: true });
    return true;
  } catch {
    return false;
  }
};
export const cron = z
  .string()
  .refine((s) => s.trim().split(/\s+/).length === 5, 'five fields: minute hour day-of-month month day-of-week')
  .refine(isCron, 'not a valid cron expression');

// Cron ticks are read in this zone (P5.1 D6). Intl knows every IANA name.
const isTimezone = (tz: string): boolean => {
  try {
    void new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
export const timezone = z.string().refine(isTimezone, 'an IANA timezone such as UTC or America/Buenos_Aires');

// `manual` opts a job out of the default. Two schedule fields on one job, or both defaults, is an error.
const job = z
  .strictObject({
    // The name becomes a file name in the state dir, so keep it a plain slug.
    name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only')
      .refine((n) => n !== SERVE_NAME, `'${SERVE_NAME}' is reserved for the serve process lock`),
    source: sourceSchema,
    target: targetSchema,
    mapping: z.record(name, name).optional(),
    // P7.2 D4: the job's configured catalog. Omitted: the source's first collection, with every mode resolved.
    collections: z.array(configuredCollection).min(1).optional(),
    batch_size: z.number().int().positive().default(1000),
    // Rejected rows a run may skip before it stops (P3.1 D3). 0: the first one fails the run.
    max_rejects_per_run: z.number().int().nonnegative().default(0),
    interval: duration.optional(),
    schedule: cron.optional(),
    manual: z.boolean().default(false),
  })
  .refine((j) => j.interval === undefined || j.schedule === undefined, {
    message: 'set interval or schedule, not both',
    path: ['schedule'],
  })
  .refine((j) => !j.manual || (j.interval === undefined && j.schedule === undefined), {
    message: 'a manual job has no interval or schedule',
    path: ['manual'],
  });

// The job's own schema, exported for a stored job: the service resolves its connections into this shape (P8.4 D4).
export const jobSchema = job;

const config = z
  .strictObject({
    timezone: timezone.default('UTC'),
    default_interval: duration.optional(),
    default_schedule: cron.optional(),
    // P6.7 D2: an OAuth client of a provider, named by its environment variables. `orbit auth NAME` consents to it once.
    integrations: z.record(integrationName, integrationSchema).default({}),
    // P6.8 D1: the hosted connect listener. Absent: none runs.
    connect: connectSchema.optional(),
    jobs: z
      .array(job)
      .min(1)
      .refine((jobs) => new Set(jobs.map((j) => j.name)).size === jobs.length, 'job names must be unique'),
  })
  .refine((c) => c.default_interval === undefined || c.default_schedule === undefined, {
    message: 'set default_interval or default_schedule, not both',
    path: ['default_schedule'],
  })
  // A source that reads a connected account (P6.6 D10) names the providers it accepts (P9.1 D3). A `local:` account names an
  // integration that must be in the config and be one of those; a vault id (acct_) is checked against the vault at run time.
  .superRefine((c, ctx) => {
    c.jobs.forEach((j, i) => {
      if (!('account' in j.source) || j.source.account === undefined || !j.source.account.startsWith('local:')) return;
      const name = j.source.account.slice('local:'.length);
      const integ = c.integrations[name];
      const path = ['jobs', i, 'source', 'account'];
      const source: Partial<SourceConnector> = SOURCES[j.source.type]; // the generic fields; a built-in leaves them out
      const who = source.label?.(j.source) ?? `a ${j.source.type} source`;
      // P6.9 D2: only the hosted connect flow shows the Picker, so a `local:` account has nothing picked.
      const refusal = source.localRefusal?.(j.source);
      if (refusal !== undefined) ctx.addIssue({ code: 'custom', message: `job '${j.name}': ${refusal}, and ${j.source.account} is local`, path });
      const accepted = source.accepts?.(j.source) ?? [];
      if (integ === undefined) {
        ctx.addIssue({ code: 'custom', message: `job '${j.name}': no integrations entry named '${name}'`, path });
      } else if (accepted.length === 0) {
        ctx.addIssue({ code: 'custom', message: `job '${j.name}': ${who} reads no connected account, and ${j.source.account} is local`, path });
      } else if (!accepted.includes(integ.provider)) {
        ctx.addIssue({ code: 'custom', message: `job '${j.name}': integration '${name}' is ${integ.provider}, and ${who} needs a ${accepted.join(' or ')} one`, path });
      }
    });
  })
  .transform((c) => ({ ...c, jobs: c.jobs.map((j) => ({ ...j, cadence: cadenceOf(j, c) })) }));

// What a scheduled job runs on, resolved once at load: the job's own value, then the config default (P5.1 D2).
export type Cadence = { kind: 'interval'; seconds: number } | { kind: 'cron'; expression: string };

function cadenceOf(
  j: { manual: boolean; interval?: number; schedule?: string },
  defaults: { default_interval?: number; default_schedule?: string },
): Cadence | null {
  if (j.manual) return null;
  if (j.interval !== undefined) return { kind: 'interval', seconds: j.interval };
  if (j.schedule !== undefined) return { kind: 'cron', expression: j.schedule };
  if (defaults.default_interval !== undefined) return { kind: 'interval', seconds: defaults.default_interval };
  if (defaults.default_schedule !== undefined) return { kind: 'cron', expression: defaults.default_schedule };
  return null;
}

export type Config = z.output<typeof config>;
export type Job = Config['jobs'][number];
export type PostgresConfig = Extract<Job['source'], { type: 'postgres' }>;
export type S3Config = Extract<Job['source'], { type: 's3' }>;

export function loadConfig(path: string): Config {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new OrbitError('config', `cannot load ${path}: ${e instanceof Error ? e.message : e}`, { cause: e });
  }
  const parsed = config.safeParse(raw);
  if (!parsed.success) throw new OrbitError('config', `invalid ${path}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// Runtime settings come from the environment, each with its default. An empty value is an error.
const settings = z.object({
  ORBIT_CONFIG: name.default('orbit.config.yaml'),
  ORBIT_STATE_DIR: name.default('.orbit'),
});

export function loadSettings(env: Env): { configPath: string; stateDir: string } {
  const parsed = settings.safeParse(env);
  if (!parsed.success) throw new OrbitError('config', `invalid environment:\n${z.prettifyError(parsed.error)}`);
  return { configPath: parsed.data.ORBIT_CONFIG, stateDir: parsed.data.ORBIT_STATE_DIR };
}

// Every `*_env` field anywhere in a job names a variable that must be set.
const envNames = (v: unknown): string[] =>
  typeof v === 'object' && v !== null
    ? Object.entries(v).flatMap(([k, x]) => (k.endsWith('_env') && typeof x === 'string' ? [x] : envNames(x)))
    : [];

export function requireEnv(job: Job, env: Env): void {
  const missing = envNames(job).filter((n) => !env[n]);
  if (missing.length) {
    throw new OrbitError('config', `job '${job.name}': missing environment variable(s): ${missing.join(', ')}`);
  }
}
