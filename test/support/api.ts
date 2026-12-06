import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { type ApiKeyRow } from '../../src/service_pg.ts';
import type { HostStore } from '../../src/host.ts';
import { type ApiStore, controlApi } from '../../src/control_api.ts';
import { type Document, documentSchema, resourceOf } from '../../src/manifest.ts';
import type { Key } from '../../src/vault.ts';

// Shared by the API tests and the CLI tests: an in-memory store with the Postgres store's contract, and a key ring for secrets.

export type Server = ReturnType<typeof controlApi>;

// Starts the API on an unused loopback port. `close` stops it.
export async function start(server: Server): Promise<{ base: string; close(): Promise<void> }> {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// A key ring with one key, for the secrets routes. Its id and bytes are fixed so a test can open what the API sealed.
export const testKey: Key = { kid: 'k1', key: Buffer.alloc(32, 7) };
export const testRing = () => ({ active: testKey, all: [testKey] });

// Documents as the manifest reads them, so defaults are filled in the same way the API fills them.
export const jobDoc = (name: string, spec: Record<string, unknown> = { source: { connection: 'app_db' }, target: { connection: 'cosmos_prod' } }): Document =>
  documentSchema.parse({ kind: 'Job', name, spec });

// The host store (P8.5) is exercised against Postgres in host_pg.test.ts. A test here that reaches it has a bug, so it fails loudly.
const unused = (name: string) => () => {
  throw new Error(`${name} is not part of this in-memory store`);
};
const hostUnused: HostStore = {
  get: unused('get'),
  getSecret: unused('getSecret'),
  tenant: unused('tenant'),
  setTenant: unused('setTenant'),
  insertConnectToken: unused('insertConnectToken'),
  redeemConnectToken: unused('redeemConnectToken'),
  insertAttempt: unused('insertAttempt'),
  claimAttempt: unused('claimAttempt'),
  finishAttempt: unused('finishAttempt'),
  findAccount: unused('findAccount'),
  upsertAccount: unused('upsertAccount'),
  addAccountEvent: unused('addAccountEvent'),
  getAccount: unused('getAccount'),
  listAccounts: unused('listAccounts'),
  accountBlob: unused('accountBlob'),
  deleteAccount: unused('deleteAccount'),
  unlinkConnector: unused('unlinkConnector'),
  pauseOwnerSyncs: unused('pauseOwnerSyncs'),
  createSync: unused('createSync'),
  listSyncs: unused('listSyncs'),
  getSync: unused('getSync'),
  deleteSync: unused('deleteSync'),
  claimDeliveries: unused('claimDeliveries'),
  markDelivered: unused('markDelivered'),
  retryDelivery: unused('retryDelivery'),
  abandonDelivery: unused('abandonDelivery'),
};

// An in-memory ApiStore. Rows are keyed by tenant, so a tenant sees only its own, as in the real store.
export function memoryStore(keys: { token: string; row: ApiKeyRow }[], accounts = new Map<string, { status: string; reason: string | null }>()) {
  const byPrefix = new Map(keys.map(({ token, row }) => [token.split('_')[1] ?? '', row]));
  const docs = new Map<string, Document>(); // `${tenant}/${resource}/${name}`
  const secrets = new Map<string, { key_id: string; blob: Buffer; updated_at: Date }>(); // `${tenant}/${name}`
  // `${tenant}/${id}`: the accounts a test has connected. A connection names one by its id.
  const calls: { method: string; args: unknown[] }[] = [];
  const record = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const within = (prefix: string) => [...docs].filter(([k]) => k.startsWith(prefix)).map(([, d]) => d);
  const store: ApiStore = {
    ...hostUnused,
    async keyByPrefix(prefix) {
      return byPrefix.get(prefix) ?? null;
    },
    async touchKey() {},
    async list(resource, tenant, limit) {
      record('list', resource, tenant, limit);
      return within(`${tenant}/${resource}/`).slice(0, limit);
    },
    async get(resource, tenant, name) {
      record('get', resource, tenant, name);
      return docs.get(`${tenant}/${resource}/${name}`) ?? null;
    },
    async remove(table, tenant, name) {
      record('remove', table, tenant, name);
      return table === 'secrets' ? secrets.delete(`${tenant}/${name}`) : docs.delete(`${tenant}/${table}/${name}`);
    },
    async putDocument(tenant, d) {
      record('putDocument', tenant, d.name);
      docs.set(`${tenant}/${resourceOf(d.kind)}/${d.name}`, d);
    },
    async putSecret(tenant, name, keyId, blob) {
      record('putSecret', tenant, name);
      secrets.set(`${tenant}/${name}`, { key_id: keyId, blob, updated_at: new Date() });
    },
    async getSecret(tenant, name) {
      record('getSecret', tenant, name);
      const s = secrets.get(`${tenant}/${name}`);
      return s === undefined ? null : { key_id: s.key_id, blob: s.blob };
    },
    async accountStatus(tenant, id) {
      return accounts.get(`${tenant}/${id}`) ?? null;
    },
    async listSecrets(tenant) {
      return [...secrets]
        .filter(([k]) => k.startsWith(`${tenant}/`))
        .map(([k, s]) => ({ name: k.slice(tenant.length + 1), key_id: s.key_id, updated_at: s.updated_at }));
    },
    async requestRun(tenant, job) {
      record('requestRun', tenant, job);
      return docs.has(`${tenant}/jobs/${job}`);
    },
    async resetCheckpoints() {},
    async listRuns(tenant, opts) {
      record('listRuns', tenant, opts);
      return [];
    },
    async getRun(tenant, id) {
      record('getRun', tenant, id);
      return null;
    },
    async runEvents(tenant, id, opts) {
      record('runEvents', tenant, id, opts);
      return [];
    },
  };
  return { store, docs, secrets, calls };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
