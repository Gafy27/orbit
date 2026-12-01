import { readFileSync } from 'node:fs';
import { Cron } from 'croner';
import { parse } from 'yaml';
import { z } from 'zod';
import { CONNECTORS } from './connectors.ts';
import { OrbitError } from './error.ts';

export type Env = Record<string, string | undefined>;

// Secrets never live in the config: only the *names* of environment variables (D3).
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name');
const name = z.string().min(1);
const names = z.array(name).min(1);
const httpUrl = z.url({ protocol: /^https?$/ });

const postgres = z.strictObject({
  type: z.literal('postgres'),
  dsn_env: envName.default('SOURCE_DATABASE_URL'),
  // A table or a view. Joins and filters belong in a view (P2.1).
  table: name,
  columns: names.optional(), // default: all columns
  watermark: name.optional(), // no watermark: full mode, re-read every run (P2.1 D2)
  key: names,
  // Rows changed in the last `lag_seconds` wait for the next run. Timestamp watermarks only (P2.1 D1).
  lag_seconds: z.number().nonnegative().default(30),
  statement_timeout_ms: z.number().int().positive().default(60_000),
});

// The single list of formats: the S3 reader table (s3.ts) is keyed by it, so adding one is a type error until it has a reader.
const formats = ['jsonl', 'csv'] as const;
export type Format = (typeof formats)[number];

const s3 = z
  .strictObject({
    type: z.literal('s3'),
    bucket: name,
    prefix: z.string().default(''),
    format: z.enum(formats),
    delimiter: z.string().length(1).optional(), // csv only; default ','
    region: name.optional(), // default: the SDK's own chain (AWS_REGION, profile)
    endpoint: httpUrl.optional(), // MinIO, R2
    force_path_style: z.boolean().optional(),
  })
  .refine((s) => s.format === 'csv' || s.delimiter === undefined, {
    message: 'delimiter applies to format csv only',
    path: ['delimiter'],
  });

// An HTTP API (P4.1). `connector` names a registry entry; its `settings` are checked against that connector's own
// schema in the job refinement below, so this file never lists a connector.
const api = z.strictObject({
  type: z.literal('api'),
  connector: name,
  token_env: envName, // the bearer token's variable; the same `*_env` rule as every other secret (D3)
  settings: z.record(z.string(), z.unknown()).default({}),
});

const target = z.strictObject({
  base_url: httpUrl
    .refine((u) => !new URL(u).username && !new URL(u).password, 'no credentials in the URL; use token_env'),
  org: name,
  table: name,
  token_env: envName.optional(),
  // Byte cap on one POST body (P1.2 D2). Cosmos's own limit is 1 MB; 1,000,000 is safe for both spellings.
  max_body_bytes: z.number().int().positive().default(1_000_000),
});

// The job name that the serve process lock takes: `<state_dir>/serve.lock` (P5.1 D3). No job may use it.
export const SERVE_NAME = 'serve';

// ---- schedules (P5.1 D2, D6, D7) -------------------------------------------

// A whole number and a unit: 30s, 5m, 1h, 1d. This table is the only place the units are spelled out.
const UNIT_SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400 } as const;
const MIN_INTERVAL_SECONDS = 1; // the floor every source shares: below it serve would busy-loop (P5.1 D7)
const duration = z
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
const cron = z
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
const timezone = z.string().refine(isTimezone, 'an IANA timezone such as UTC or America/Buenos_Aires');

// `manual` opts a job out of the default. Two schedule fields on one job, or both defaults, is an error.
const job = z
  .strictObject({
    // The name becomes a file name in the state dir, so keep it a plain slug.
    name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only')
      .refine((n) => n !== SERVE_NAME, `'${SERVE_NAME}' is reserved for the serve process lock`),
    source: z.discriminatedUnion('type', [postgres, s3, api]),
    target,
    mapping: z.record(name, name).optional(),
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
  })
  .superRefine((j, ctx) => {
    if (j.source.type !== 'api') return;
    const { connector, settings } = j.source;
    const impl = CONNECTORS[connector];
    if (!impl) {
      const known = Object.keys(CONNECTORS).join(', ') || 'none yet';
      ctx.addIssue({ code: 'custom', message: `unknown connector '${connector}' (known: ${known})`, path: ['source', 'connector'] });
      return;
    }
    const parsed = impl.settings.safeParse(settings);
    if (!parsed.success) {
      ctx.addIssue({ code: 'custom', message: z.prettifyError(parsed.error), path: ['source', 'settings'] });
    }
  });

const config = z
  .strictObject({
    timezone: timezone.default('UTC'),
    default_interval: duration.optional(),
    default_schedule: cron.optional(),
    jobs: z
      .array(job)
      .min(1)
      .refine((jobs) => new Set(jobs.map((j) => j.name)).size === jobs.length, 'job names must be unique'),
  })
  .refine((c) => c.default_interval === undefined || c.default_schedule === undefined, {
    message: 'set default_interval or default_schedule, not both',
    path: ['default_schedule'],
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
