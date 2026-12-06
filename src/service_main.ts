import { Pool } from 'pg';
import { z } from 'zod';
import { controlApi, mintKey, type Log } from './control_api.ts';
import { OrbitError } from './error.ts';
import { runWebhooks } from './host.ts';
import { secureUrl } from './schema.ts';
import { identifier } from './service_schema.ts';
import { serviceStore, type ServiceStore } from './service_pg.ts';
import { ringFrom } from './vault.ts';
import { caOf, checkAtLeast, DEFAULT_SCHEMA, migrate, schemaName, withClient } from './vault_pg.ts';

// P8.2, P8.1 D6: the two service commands, `orbit api` and `orbit migrate`. Both read the same environment, and neither reads
// a config file: the service keeps its state in the database.

type Env = Record<string, string | undefined>;

// What every service process needs to reach the database (P8.1 D6, P8.6 D4). Each value has its default here and nowhere else.
export const databaseSettings = z.object({
  ORBIT_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' }),
  ORBIT_DATABASE_CA_FILE: z.string().min(1),
  ORBIT_DATABASE_SCHEMA: schemaName.default(DEFAULT_SCHEMA),
  ORBIT_DATABASE_POOL: z.coerce.number().int().min(1).default(5), // P8.6 D4: connections per process
});

// Parses an environment against a schema. A value that does not fit names the variable, never the value.
export function settingsOf<T extends z.ZodType>(schema: T, env: Env): z.output<T> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw new OrbitError('config', `invalid environment:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const settings = databaseSettings.extend({
  ORBIT_API_HOST: z.string().min(1).default('127.0.0.1'),
  ORBIT_API_PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  // P8.5 D2: the hosted connect pages and their redirect URI are built from this. Optional: an API with no hosted connect runs without it.
  ORBIT_PUBLIC_URL: secureUrl.transform((u) => u.replace(/\/+$/, '')).optional(),
});

// The database is always verified TLS against the named CA (P6.7 D6). Nothing here turns verification off.
const tls = (caFile: string) => ({ ca: caOf(caFile), rejectUnauthorized: true });

export function poolFor(s: z.output<typeof databaseSettings>, application: string): Pool {
  return new Pool({
    connectionString: s.ORBIT_DATABASE_URL,
    ssl: tls(s.ORBIT_DATABASE_CA_FILE),
    application_name: application,
    max: s.ORBIT_DATABASE_POOL,
  });
}

// Runs until `stop` aborts. The database checks run on each readiness probe, so a lost database shows as not ready.
export async function runApi(env: Env, log: Log, stop: AbortSignal): Promise<number> {
  const s = settingsOf(settings, env);
  const pool = poolFor(s, 'orbit/api');
  // An idle client that fails must not end the process; the next request gets a fresh one.
  pool.on('error', (e) => log({ event: 'api.pool', message: e.message }));

  const ready = async (): Promise<void> => {
    const c = await pool.connect();
    try {
      await c.query('select 1');
      await checkAtLeast(c, s.ORBIT_DATABASE_SCHEMA);
    } finally {
      c.release();
    }
  };

  // The key ring is read when a secret is written, so an API that stores no secret needs no ORBIT_TOKEN_KEYS.
  const store = serviceStore(pool, s.ORBIT_DATABASE_SCHEMA);
  const ring = () => ringFrom(env);
  const server = controlApi({ store, ready, log, ring, publicUrl: s.ORBIT_PUBLIC_URL });
  await new Promise<void>((ok) => server.listen(s.ORBIT_API_PORT, s.ORBIT_API_HOST, ok));
  log({ event: 'api', host: s.ORBIT_API_HOST, port: s.ORBIT_API_PORT });
  // P8.5 D5: the webhook sender runs beside the API until `stop`.
  const hooks = runWebhooks({ store, ring, publicUrl: s.ORBIT_PUBLIC_URL, log }, stop);

  await new Promise<void>((ok) => {
    if (stop.aborted) ok();
    else stop.addEventListener('abort', () => ok(), { once: true });
  });
  await new Promise<void>((ok) => server.close(() => ok()));
  await hooks;
  await pool.end();
  return 0;
}

// Brings the schema to the build's version. With `bootstrapTenant`, also creates that tenant and its first admin key. The key is
// printed here, once, because it is never stored in a form that can be shown again (P8.2 D2).
export async function runMigrate(env: Env, bootstrapTenant: string | undefined, log: Log): Promise<number> {
  const s = settingsOf(databaseSettings, env);
  // The name is checked before the schema is touched, so a typo changes nothing.
  const name = bootstrapTenant === undefined ? undefined : identifier.safeParse(bootstrapTenant);
  if (name && !name.success) throw new OrbitError('config', `--bootstrap-tenant: ${z.prettifyError(name.error)}`);

  const version = await migrate(s.ORBIT_DATABASE_URL, s.ORBIT_DATABASE_CA_FILE, s.ORBIT_DATABASE_SCHEMA);
  log({ event: 'migrate', version });
  if (name === undefined) return 0;

  const token = await withClient(s.ORBIT_DATABASE_URL, s.ORBIT_DATABASE_CA_FILE, (c) =>
    bootstrap(serviceStore(c, s.ORBIT_DATABASE_SCHEMA), name.data),
  );
  console.log(`tenant ${name.data}: first admin key, shown once. Store it now:\n${token}`);
  return 0;
}

export async function bootstrap(store: ServiceStore, tenantName: string): Promise<string> {
  const tenant = await store.createTenant(tenantName);
  const key = mintKey();
  await store.createKey(tenant, { name: 'bootstrap', prefix: key.prefix, hash: key.hash, scopes: ['admin'] });
  return key.token;
}
