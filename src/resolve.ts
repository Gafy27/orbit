import { z } from 'zod';
import { type Env, type Job, jobSchema } from './config.ts';
import { OrbitError } from './error.ts';
import type { ServiceStore } from './service_pg.ts';
import { lowerSecrets, openSecret, type SecretRef } from './secrets.ts';
import type { Key } from './vault.ts';

// P8.4 D4. The worker's view of a stored job, and the connection check (D1). A stored job becomes the same Job the file mode runs,
// with each secret opened into `env` in memory. Nothing is written to disk. A missing or unreadable secret, or an account that is
// not active, stops the job before any connector opens (class config, or auth for the account).

export type Store = Pick<ServiceStore, 'get' | 'getSecret' | 'accountStatus'>;

export interface Resolved {
  job: Job;
  env: Env; // what the connectors read: each `*_env` name a secret reference became, with its value
  values: string[]; // the resolved values, for the run's redaction deny list (P8.4 D3)
}

interface Side {
  role: string;
  spec: Record<string, unknown>; // the connection's settings, with each secret reference already an `_env` name
  env: Record<string, string>; // the values those names hold
  secrets: string[]; // the names of the secrets it opened
}

// One connection, as a connector reads it. Shared by a run and by the check, so both fail the same way. `refs` is the run's list.
async function openConnection(store: Store, keys: Key[], tenant: string, name: string, refs: SecretRef[]): Promise<Side> {
  const row = await store.get('connections', tenant, name);
  if (row?.kind !== 'Connection') throw new OrbitError('config', `connection ${name} is not stored`);
  const from = refs.length;
  const spec = lowerSecrets(row.spec, refs);
  const mine = refs.slice(from);
  const env: Record<string, string> = {};
  for (const ref of mine) {
    const stored = await store.getSecret(tenant, ref.secret);
    if (stored === null) throw new OrbitError('config', `secret ${ref.secret} is not set; connection ${name} needs it`);
    env[ref.env] = openSecret(keys, tenant, ref.secret, stored.blob);
  }
  const account = spec.account;
  if (typeof account === 'string') {
    const a = await store.accountStatus(tenant, account);
    if (a?.status !== 'active') {
      const state = a === null ? 'not stored' : [a.status, a.reason].filter(Boolean).join(', ');
      throw new OrbitError('auth', `account ${account} (connection ${name}) is ${state}`);
    }
  }
  return { role: row.role, spec, env, secrets: mine.map((r) => r.secret) };
}

// A job's source and target: each names a connection, and its own fields (a table, a key) are added to the connection's settings.
export async function resolveJob(store: Store, keys: Key[], tenant: string, name: string): Promise<Resolved> {
  const doc = await store.get('jobs', tenant, name);
  if (doc?.kind !== 'Job') throw new OrbitError('config', `job ${name} is not stored`);
  const refs: SecretRef[] = [];
  const env: Record<string, string> = {};

  const side = async (ref: { connection: string } & Record<string, unknown>, role: 'source' | 'destination') => {
    const { connection, ...own } = ref;
    const c = await openConnection(store, keys, tenant, connection, refs);
    if (c.role !== role) throw new OrbitError('config', `job ${name}: ${connection} is a ${c.role} connection, and this side needs a ${role}`);
    const clash = Object.keys(own).filter((k) => Object.hasOwn(c.spec, k));
    if (clash.length > 0) throw new OrbitError('config', `job ${name}: ${clash.join(', ')} set on both connection ${connection} and the job`);
    Object.assign(env, c.env);
    return { ...c.spec, ...own };
  };

  const source = await side(doc.spec.source, 'source');
  const target = await side(doc.spec.target, 'destination');
  const parsed = jobSchema.safeParse({ ...doc.spec, name, source, target });
  if (!parsed.success) throw new OrbitError('config', `job ${name}:\n${z.prettifyError(parsed.error)}`);
  // A stored job runs when it is asked to; its schedule is the worker's (P8.6), so it has no cadence here.
  return { job: { ...parsed.data, cadence: null }, env, values: Object.values(env) };
}

// POST /v1/connections/{name}/check (P8.4 D1). Opens the connection's secrets and reads its account, and sends nothing.
export async function checkConnection(store: Store, keys: Key[], tenant: string, name: string) {
  const c = await openConnection(store, keys, tenant, name, []);
  return { name, role: c.role, secrets: c.secrets };
}
