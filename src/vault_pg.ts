import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { z } from 'zod';
import { OrbitError } from './error.ts';
import { SERVICE_STEPS, type Step } from './service_schema.ts';

// P6.7 D6: the vault's Postgres schema. Only `migrate` (run by `orbit vault migrate`) changes it. `checkVersion` is what serve
// and run call before they start, and they refuse any version but the one this build was made for (L5). The service tables
// (P8.1) are steps in the same schema, so the same migrate covers both. `checkAtLeast` is what the service calls (P8.1 D6).

export const DEFAULT_SCHEMA = 'orbit';

export const schemaName = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/, 'a lowercase name: letters, digits and "_", not starting with a digit');
const dsnUrl = z.url({ protocol: /^postgres(ql)?$/ });

// One step per version, applied in order inside one transaction: a step that fails leaves the database at the version before it.
// The schema name is checked by `schemaName`, so it is safe to place in the SQL as a quoted identifier.
const VAULT_STEPS: Step[] = [
  {
    version: 1,
    sql: (s) => `
      create schema if not exists ${s};

      create table ${s}.schema_version (
        singleton boolean primary key default true check (singleton),
        version integer not null,
        applied_at timestamptz not null default now()
      );

      create table ${s}.accounts (
        id text primary key check (id ~ '^acct_[A-Za-z0-9_-]+$'),
        integration text not null check (integration ~ '^[A-Za-z0-9][A-Za-z0-9._-]*$'),
        owner text not null check (length(owner) between 1 and 512),
        subject_id text not null check (length(subject_id) > 0),
        subject_label text not null,
        scopes text[] not null default '{}',
        status text not null check (status in ('active', 'dead', 'disabled')),
        reason text,
        check (
          (status = 'active' and reason is null)
          or (status = 'dead' and reason in ('refused', 'revoked_by_user', 'revoked_by_provider_event', 'scope_missing'))
          or (status = 'disabled' and reason = 'paused')
        ),
        key_id text not null check (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
        token_blob bytea not null check (octet_length(token_blob) > 28),
        version integer not null check (version >= 1),
        connected_at timestamptz not null default now(),
        refreshed_at timestamptz not null default now(),
        last_used_at timestamptz,
        unique (integration, owner, subject_id)
      );

      create table ${s}.leases (
        account_id text primary key references ${s}.accounts (id) on delete cascade,
        holder text not null,
        expires_at timestamptz not null
      );

      create table ${s}.account_events (
        id uuid primary key default gen_random_uuid(),
        account_id text not null,
        owner text not null,
        integration text not null,
        kind text not null check (kind in ('connected', 'reconnected', 'dead', 'recovered', 'paused', 'resumed', 'deleted')),
        status text check (status in ('active', 'dead', 'disabled')),
        reason text,
        actor text,
        occurred_at timestamptz not null default now(),
        delivered_at timestamptz,
        attempts integer not null default 0 check (attempts >= 0)
      );

      create index account_events_undelivered on ${s}.account_events (occurred_at) where delivered_at is null;
    `,
  },
  {
    // A CHECK passes on NULL, so v1 let a dead row through with no reason. v2 drops that check and adds one that requires it.
    version: 2,
    sql: (s) => `
      alter table ${s}.accounts drop constraint accounts_check;
      alter table ${s}.accounts add constraint accounts_status_reason_fit check (
        (status = 'active' and reason is null)
        or (status = 'dead' and reason is not null and reason in ('refused', 'revoked_by_user', 'revoked_by_provider_event', 'scope_missing'))
        or (status = 'disabled' and reason = 'paused')
      );
    `,
  },
];

const STEPS: Step[] = [...VAULT_STEPS, ...SERVICE_STEPS];

// The version this build runs. Each step is one version; a new step is a new version.
export const SCHEMA_VERSION = STEPS.at(-1)?.version ?? 0;

// Version 0 is "no vault schema yet". A missing table or an empty row reads as 0.
async function versionIn(c: Pick<Client, 'query'>, s: string): Promise<number> {
  const found = await c.query<{ t: string | null }>('select to_regclass($1) as t', [`"${s}".schema_version`]);
  if (found.rows[0]?.t == null) return 0;
  const row = await c.query<{ version: number }>(`select version from "${s}".schema_version`);
  return row.rows[0]?.version ?? 0;
}

// The CA is the one that signed the database server's certificate (Supabase: its Root 2021 CA). Verification is never off.
export function caOf(caFile: string): string {
  let pem: string;
  try {
    pem = readFileSync(caFile, 'utf8');
  } catch (e) {
    throw new OrbitError('config', `cannot read the vault CA file ${caFile}: ${(e as Error).message}`, { cause: e });
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new OrbitError('config', `${caFile} holds no PEM certificate`);
  return pem;
}

// Runs `work` on a verified TLS connection. A database error becomes a state error carrying its SQLSTATE; the DSN never appears.
export async function withClient<T>(dsn: string, caFile: string, work: (c: Client) => Promise<T>): Promise<T> {
  const parsed = dsnUrl.safeParse(dsn);
  if (!parsed.success) throw new OrbitError('config', 'the vault DSN must be a postgres:// URL');
  const c = new Client({ connectionString: dsn, ssl: { ca: caOf(caFile), rejectUnauthorized: true }, application_name: 'orbit/vault' });
  try {
    await c.connect();
    return await work(c);
  } catch (e) {
    if (e instanceof OrbitError) throw e;
    const err = e as { code?: string; message?: string };
    throw new OrbitError('state', `vault database error ${err.code ?? 'unknown'}: ${err.message ?? 'no message'}`, { cause: e });
  } finally {
    await c.end().catch(() => {});
  }
}

// `orbit vault migrate`: brings the schema to SCHEMA_VERSION. A transaction-level advisory lock makes two concurrent migrations
// queue, and a transaction lock releases itself, so it is safe behind a transaction pooler (P6.7 D6). Returns the version reached.
const validSchema = (schema: string): string => {
  const s = schemaName.safeParse(schema);
  if (!s.success) throw new OrbitError('config', `vault schema: ${z.prettifyError(s.error)}`);
  return s.data;
};

export async function migrate(dsn: string, caFile: string, schema: string = DEFAULT_SCHEMA): Promise<number> {
  const s = validSchema(schema);
  return withClient(dsn, caFile, (c) => migrateClient(c, s));
}

// The migration on an open client. `upTo` stops early; the upgrade test uses it to build an older schema. Returns the version reached.
export async function migrateClient(c: Client, schema: string, upTo: number = SCHEMA_VERSION): Promise<number> {
  const s = validSchema(schema);
  await c.query('begin');
  try {
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [`orbit.vault.${s}`]);
    const current = await versionIn(c, s);
    if (current > SCHEMA_VERSION) {
      throw new OrbitError('config', `schema ${s} is at version ${current}; this Orbit knows ${SCHEMA_VERSION}. Upgrade Orbit; never downgrade the schema`);
    }
    let reached = current;
    for (const step of STEPS.filter((x) => x.version > current && x.version <= upTo)) {
      await c.query(step.sql(`"${s}"`));
      await c.query(
        `insert into "${s}".schema_version (singleton, version) values (true, $1)
         on conflict (singleton) do update set version = excluded.version, applied_at = now()`,
        [step.version],
      );
      reached = step.version;
    }
    await c.query('commit');
    return reached;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  }
}

// What the service API and worker call before they start (P8.1 D6). An older schema is refused; a newer one is accepted, because
// steps are additive and this build keeps working on it. Reads only.
export async function checkAtLeast(c: Pick<Client, 'query'>, schema: string): Promise<void> {
  const s = validSchema(schema);
  const current = await versionIn(c, s);
  if (current < SCHEMA_VERSION) {
    throw new OrbitError('config', `schema ${s} is at version ${current}, this Orbit needs at least ${SCHEMA_VERSION}; run the migration first`);
  }
}

// What serve and run call before they start (L5). Reads only; never alters the schema.
export async function checkVersion(dsn: string, caFile: string, schema: string = DEFAULT_SCHEMA): Promise<void> {
  const s = validSchema(schema);
  await withClient(dsn, caFile, async (c) => {
    const current = await versionIn(c, s);
    if (current === 0) throw new OrbitError('config', `no vault schema in ${s}; run: orbit vault migrate`);
    if (current !== SCHEMA_VERSION) {
      throw new OrbitError('config', `vault schema ${s} is at version ${current}, this Orbit needs ${SCHEMA_VERSION}; run: orbit vault migrate`);
    }
  });
}
