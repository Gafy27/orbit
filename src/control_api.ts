import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { ApiError, notFound, STATUS } from './api_error.ts';
import { bodyOf, changes, readDocuments, RESOURCES, type Resource, resourceOf, specHash } from './manifest.ts';
import { type ApiKeyRow, type ServiceStore, type Table } from './service_pg.ts';
import { identifier } from './service_schema.ts';
import { OrbitError } from './error.ts';
import {
  accountId,
  actingQuery,
  browserCookie,
  callbackQuery,
  connectTokenBody,
  createSync,
  deleteSync,
  finishConsent,
  getAccount,
  getSync,
  type HostDeps,
  type HostStore,
  listAccounts,
  listSyncs,
  mintConnectToken,
  ownerPage,
  removeAccount,
  removeOwnerAccounts,
  removeOwnerQuery,
  type Out,
  setTenant,
  startConsent,
  syncBody,
  tenantBody,
} from './host.ts';
import { checkConnection } from './resolve.ts';
import { sealSecret } from './secrets.ts';
import type { Key } from './vault.ts';

// P8.2. The whole surface is one route table. A route says its method, its path, its query and body schemas and its handler. The
// router, the key check, the validation, the error shape and the audit line are written once, here, and read the table.
// Admin keys reach every route. A `connect` key reaches the routes a host application uses (P8.5); the hosted pages take no key.

export { ApiError };
export type ApiStore = Pick<
  ServiceStore,
  | 'keyByPrefix'
  | 'touchKey'
  | 'list'
  | 'get'
  | 'remove'
  | 'putDocument'
  | 'putSecret'
  | 'listSecrets'
  | 'requestRun'
  | 'resetCheckpoints'
  | 'listRuns'
  | 'getRun'
  | 'runEvents'
  | 'getSecret'
  | 'accountStatus'
> &
  HostStore;
export type Log = (event: Record<string, unknown>) => void;
export type Ring = { active: Key; all: Key[] };

// The request limits, each default in this one schema. A manifest of hundreds of documents fits well inside the body limit.
const limits = z
  .object({
    maxBodyBytes: z.number().int().positive().default(1 << 20),
    maxDocuments: z.number().int().positive().default(500),
    maxSecretBytes: z.number().int().positive().default(16 * 1024),
  })
  .parse({});

// ---- keys (P8.2 D2): `orb_<prefix>_<secret>`. The prefix finds the row; the hash of the whole token is compared.

const KEY = /^orb_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export function mintKey(): { token: string; prefix: string; hash: string } {
  const prefix = randomBytes(6).toString('hex');
  const token = `orb_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { token, prefix, hash: sha256(token) };
}

// ---- errors: a code names its status once; every failure leaves as { error: { code, message } } (P8.2 D3).

const found = <T>(v: T | null | false): T => {
  if (v === null || v === false) throw notFound();
  return v;
};

// ---- routes

// Path placeholders are checked here. A value that fails its schema cannot name a row, so it is a 404 and never reaches the database.
const connectToken = z.string().regex(/^orct_[A-Za-z0-9_-]{43}$/); // P8.5 D1: the token a host's backend minted
const PARAMS: Record<string, z.ZodType> = { name: identifier, id: z.uuid(), account: accountId, token: connectToken };

const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const runsPage = page.extend({ job: identifier.optional() });
const eventsPage = page.extend({ after: z.coerce.number().int().min(0).default(0) });
const applyQuery = z.object({ dry_run: z.stringbool().default(false) });
const applyBody = z.object({ documents: z.array(z.unknown()).min(1).max(limits.maxDocuments) });
const secretBody = z.object({ value: z.string().min(1).max(limits.maxSecretBytes) });

export interface Call {
  key: ApiKeyRow | undefined; // undefined only on the open routes (health and the hosted pages)
  params: Record<string, string>;
  query: any;
  body: any;
  store: ApiStore;
  ready: () => Promise<void>;
  ring: () => Ring;
  host: HostDeps;
  cookie: string | undefined; // the hosted consent's browser cookie (P8.5 D2)
}
const ok = (body: unknown, status = 200): Out => ({ status, body });
const arg = (c: Call, k: string): string => {
  const v = c.params[k];
  if (v === undefined) throw new ApiError('internal', `no path value ${k}`);
  return v;
};
const tenant = (c: Call): string => {
  if (c.key === undefined) throw new ApiError('internal', 'a route without a key reached a tenant read');
  return c.key.tenant_id;
};
// P8.7 D3: the owner an account call acts for. A connect key names one. An admin key names one, or none for the whole tenant.
const actingOwner = (c: Call, owner: string | undefined): string | null => {
  if (owner !== undefined) return owner;
  if (c.key?.scopes.includes('admin')) return null;
  throw new ApiError('invalid', 'owner is required: name the member whose account this is');
};
// The vault's key ring. A missing ring is a 503 that names the variable, never a value.
const ringOf = (c: Call): Ring => {
  try {
    return c.ring();
  } catch (e) {
    throw new ApiError('unavailable', (e as Error).message);
  }
};

interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  query?: z.ZodType;
  body?: z.ZodType;
  write?: boolean | ((c: Call) => boolean); // P8.2 D5: a write logs one audit line; a dry run is not a write
  open?: boolean; // no key needed
  scope?: 'connect'; // P8.5: the route also accepts a connect key; without it, only an admin key
  run: (c: Call) => Promise<Out>;
}

// DELETE of one row in a table: the named resources and the secrets share it.
const removable = (table: Table, path: string): Route => ({
  method: 'DELETE',
  path,
  write: true,
  run: async (c) => {
    if (!(await c.store.remove(table, tenant(c), arg(c, 'name')))) throw notFound();
    return ok({ deleted: arg(c, 'name') });
  },
});

// The named resources (jobs, connections, integrations) share one list, read and delete. Their reads return documents (P8.3 D2).
const named = (resource: Resource): Route[] => [
  {
    method: 'GET',
    path: `/v1/${resource}`,
    query: page,
    run: async (c) => ok({ items: await c.store.list(resource, tenant(c), c.query.limit) }),
  },
  {
    method: 'GET',
    path: `/v1/${resource}/{name}`,
    run: async (c) => ok(found(await c.store.get(resource, tenant(c), arg(c, 'name')))),
  },
  removable(resource, `/v1/${resource}/{name}`),
];

// P8.3 D4. Each document is created, updated or unchanged. A dry run decides the same and writes nothing. Each write is an
// upsert, so an apply that fails part way and is run again ends in the same state.
async function applyDocuments(store: ApiStore, tenant: string, raws: unknown[], dryRun: boolean) {
  const { docs, problems } = readDocuments(raws);
  // P8.4 D5: a connection names an account, which must already be stored. Checked before anything is written.
  for (const d of docs) {
    if (d.kind === 'Connection' && typeof d.spec.account === 'string' && (await store.accountStatus(tenant, d.spec.account)) === null) {
      problems.push(`${d.name} spec.account: no account ${d.spec.account} in this tenant`);
    }
  }
  if (problems.length > 0) throw new ApiError('invalid', problems.join('\n'));
  const results = [];
  for (const d of docs) {
    const stored = await store.get(resourceOf(d.kind), tenant, d.name);
    const action = stored === null ? 'create' : specHash(bodyOf(stored)) === specHash(bodyOf(d)) ? 'unchanged' : 'update';
    if (action !== 'unchanged' && !dryRun) await store.putDocument(tenant, d);
    const diff = stored !== null && action === 'update' ? { changes: changes(bodyOf(stored), bodyOf(d)) } : {};
    results.push({ kind: d.kind, name: d.name, action, ...diff });
  }
  return { dry_run: dryRun, results };
}

const routes: Route[] = [
  { method: 'GET', path: '/healthz', open: true, run: async () => ok({ status: 'ok' }) },
  {
    method: 'GET',
    path: '/readyz',
    open: true,
    run: async (c) => {
      await c.ready().catch(() => {
        throw new ApiError('unavailable', 'the database is not ready');
      });
      return ok({ status: 'ready' });
    },
  },
  ...RESOURCES.flatMap(named),
  {
    method: 'POST',
    path: '/v1/apply',
    query: applyQuery,
    body: applyBody,
    write: (c) => c.query.dry_run !== true,
    run: async (c) => ok(await applyDocuments(c.store, tenant(c), c.body.documents, c.query.dry_run)),
  },
  // P8.4 D6, P8.2 D1: an integration is one document. PUT takes the document `kind: Integration` names and applies it, as apply does.
  {
    method: 'PUT',
    path: '/v1/integrations/{name}',
    body: z.looseObject({ kind: z.literal('Integration'), name: z.string() }),
    write: true,
    run: async (c) => {
      if (c.body.name !== arg(c, 'name')) {
        throw new ApiError('invalid', `the path names ${arg(c, 'name')}, and the document names ${c.body.name}`);
      }
      return ok(await applyDocuments(c.store, tenant(c), [c.body], false));
    },
  },
  // P8.4 D1: a connection's secrets open and its account is active. Reads only; nothing is sent.
  {
    method: 'POST',
    path: '/v1/connections/{name}/check',
    run: async (c) => {
      found(await c.store.get('connections', tenant(c), arg(c, 'name')));
      const keys = ringOf(c).all;
      try {
        return ok(await checkConnection(c.store, keys, tenant(c), arg(c, 'name')));
      } catch (e) {
        if (e instanceof OrbitError) throw new ApiError('invalid', e.message);
        throw e;
      }
    },
  },
  // P8.4 D3: secrets are write-only. The API lists their names and times, and never returns a value.
  {
    method: 'GET',
    path: '/v1/secrets',
    run: async (c) => ok({ items: await c.store.listSecrets(tenant(c)) }),
  },
  {
    method: 'PUT',
    path: '/v1/secrets/{name}',
    body: secretBody,
    write: true,
    run: async (c) => {
      const name = arg(c, 'name');
      const key = ringOf(c).active;
      await c.store.putSecret(tenant(c), name, key.kid, sealSecret(key, tenant(c), name, c.body.value));
      return ok({ name, key_id: key.kid });
    },
  },
  removable('secrets', '/v1/secrets/{name}'),
  {
    // P8.2 D1: "start now" makes the job due. The worker's claim (P8.6) runs it.
    method: 'POST',
    path: '/v1/jobs/{name}/runs',
    write: true,
    run: async (c) => {
      if (!(await c.store.requestRun(tenant(c), arg(c, 'name')))) throw notFound();
      return ok({ job: arg(c, 'name'), queued: true }, 202);
    },
  },
  {
    method: 'POST',
    path: '/v1/jobs/{name}/reset',
    write: true,
    run: async (c) => {
      found(await c.store.get('jobs', tenant(c), arg(c, 'name')));
      await c.store.resetCheckpoints(tenant(c), arg(c, 'name'));
      return ok({ job: arg(c, 'name'), reset: true });
    },
  },
  {
    method: 'GET',
    path: '/v1/runs',
    query: runsPage,
    run: async (c) => ok({ items: await c.store.listRuns(tenant(c), { job: c.query.job, limit: c.query.limit }) }),
  },
  {
    method: 'GET',
    path: '/v1/runs/{id}',
    run: async (c) => ok(found(await c.store.getRun(tenant(c), arg(c, 'id')))),
  },
  {
    method: 'GET',
    path: '/v1/runs/{id}/events',
    query: eventsPage,
    run: async (c) => {
      found(await c.store.getRun(tenant(c), arg(c, 'id')));
      const items = await c.store.runEvents(tenant(c), arg(c, 'id'), { after: c.query.after, limit: c.query.limit });
      return ok({ items });
    },
  },
  // ---- P8.5: connect for host applications. A host's backend mints a token for one of its users; the browser visits the two
  // hosted pages, which take no key, only the token and the cookie. The syncs and accounts it then manages take a connect key.
  {
    method: 'POST',
    path: '/v1/connect/tokens',
    scope: 'connect',
    body: connectTokenBody,
    write: true,
    run: (c) => mintConnectToken(c.host, tenant(c), c.body),
  },
  { method: 'GET', path: '/connect/{token}', open: true, run: (c) => startConsent(c.host, arg(c, 'token')) },
  { method: 'GET', path: '/connect/callback', open: true, query: callbackQuery, run: (c) => finishConsent(c.host, c.query, c.cookie) },
  { method: 'POST', path: '/v1/syncs', scope: 'connect', body: syncBody, write: true, run: (c) => createSync(c.host, tenant(c), c.body) },
  { method: 'GET', path: '/v1/syncs', scope: 'connect', query: ownerPage, run: (c) => listSyncs(c.host, tenant(c), c.query) },
  { method: 'GET', path: '/v1/syncs/{name}', scope: 'connect', run: (c) => getSync(c.host, tenant(c), arg(c, 'name')) },
  { method: 'DELETE', path: '/v1/syncs/{name}', scope: 'connect', write: true, run: (c) => deleteSync(c.host, tenant(c), arg(c, 'name')) },
  // P8.7 D3, D5: an account is seen by its owner and by the tenant's shared accounts (see actingOwner). A member's removal is one call.
  {
    method: 'GET',
    path: '/v1/accounts',
    scope: 'connect',
    query: actingQuery,
    run: (c) => listAccounts(c.host, tenant(c), actingOwner(c, c.query.owner)),
  },
  {
    method: 'GET',
    path: '/v1/accounts/{account}',
    scope: 'connect',
    query: actingQuery,
    run: (c) => getAccount(c.host, tenant(c), arg(c, 'account'), actingOwner(c, c.query.owner)),
  },
  {
    method: 'DELETE',
    path: '/v1/accounts/{account}',
    scope: 'connect',
    query: actingQuery,
    write: true,
    run: (c) => removeAccount(c.host, tenant(c), arg(c, 'account'), actingOwner(c, c.query.owner)),
  },
  {
    method: 'DELETE',
    path: '/v1/accounts',
    scope: 'connect',
    query: removeOwnerQuery,
    write: (c) => c.query.dry_run !== true,
    run: (c) => removeOwnerAccounts(c.host, tenant(c), c.query),
  },
  { method: 'PUT', path: '/v1/tenant', body: tenantBody, write: true, run: (c) => setTenant(c.host, tenant(c), c.body) },
];

// ---- the router

interface Compiled {
  route: Route;
  re: RegExp;
}

// `{name}` becomes a named group. A placeholder with no schema in PARAMS is a bug in the table, so it fails at start.
function compile(table: Route[]): Compiled[] {
  return table.map((route) => {
    for (const m of route.path.matchAll(/\{(\w+)\}/g)) {
      const name = m[1] ?? '';
      if (!(name in PARAMS)) throw new Error(`route ${route.path}: no schema for {${name}}`);
    }
    return { route, re: new RegExp(`^${route.path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`) };
  });
}

function match(table: Compiled[], method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
  for (const { route, re } of table) {
    const m = re.exec(path);
    if (route.method !== method || !m) continue;
    const params = { ...m.groups } as Record<string, string>;
    if (Object.entries(params).every(([k, v]) => PARAMS[k]?.safeParse(v).success === true)) return { route, params };
  }
  return undefined;
}

// ---- auth (P8.2 D2): the key fixes the tenant; a key that is missing, unknown, revoked or wrong is one 401.

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
};

async function authenticate(store: ApiStore, header: string | undefined): Promise<ApiKeyRow> {
  const m = KEY.exec(/^Bearer (\S+)$/.exec(header ?? '')?.[1] ?? '');
  const prefix = m?.[1];
  const row = prefix === undefined ? null : await store.keyByPrefix(prefix);
  if (!m || !row || !same(row.hash, sha256(m[0]))) throw new ApiError('unauthorized', 'a valid API key is required');
  void store.touchKey(row.id).catch(() => {});
  return row;
}

// ---- requests and responses

// A JSON body, read whole and capped. A body that is too large or not JSON is a 422 like any other invalid input.
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limits.maxBodyBytes) throw new ApiError('invalid', `the body is larger than ${limits.maxBodyBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError('invalid', 'the body is not JSON');
  }
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

function failure(e: unknown): { status: number; body: unknown } {
  if (e instanceof ApiError) return { status: STATUS[e.code], body: { error: { code: e.code, message: e.message } } };
  if (e instanceof z.ZodError) {
    return { status: STATUS.invalid, body: { error: { code: 'invalid', message: z.prettifyError(e), issues: e.issues } } };
  }
  return { status: STATUS.internal, body: { error: { code: 'internal', message: 'internal error' } } };
}

// ---- the server

export interface ApiDeps {
  store: ApiStore;
  ready: () => Promise<void>;
  log: Log;
  ring: () => Ring; // the vault's key ring, read when a secret is written (P8.4 D2)
  publicUrl?: string; // ORBIT_PUBLIC_URL: the base of the hosted connect pages (P8.5 D2)
  fetch?: typeof fetch; // a test seam for the provider and webhook calls
}

// P8.2 D2: admin reaches every route; a connect key reaches the routes that say so (P8.5).
const allowed = (key: ApiKeyRow, route: Route): boolean => key.scopes.includes('admin') || (route.scope === 'connect' && key.scopes.includes('connect'));

export function controlApi(deps: ApiDeps): Server {
  const table = compile(routes);
  const host: HostDeps = { store: deps.store, ring: deps.ring, publicUrl: deps.publicUrl, fetch: deps.fetch, log: deps.log };

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const hit = match(table, req.method ?? '', url.pathname);
    const label = hit ? `${hit.route.method} ${hit.route.path}` : 'unmatched';
    try {
      if (!hit) throw notFound();
      const { route, params } = hit;
      const key = route.open ? undefined : await authenticate(deps.store, req.headers.authorization);
      if (key && !allowed(key, route)) throw new ApiError('forbidden', 'this key lacks the scope this route needs');
      const query = route.query ? route.query.parse(Object.fromEntries(url.searchParams)) : undefined;
      const body = route.body ? route.body.parse(await readJson(req)) : undefined;
      const call: Call = { key, params, query, body, store: deps.store, ready: deps.ready, ring: deps.ring, host, cookie: browserCookie(req.headers.cookie) };
      const out = await route.run(call);
      // P8.2 D5: one line per write. The key's id and the resource name; never a value.
      const wrote = typeof route.write === 'function' ? route.write(call) : route.write === true;
      if (wrote && key) deps.log({ event: 'api.write', key: key.id, route: label, resource: params.name ?? params.id ?? params.account });
      // A route with no body answers a browser: a page, or a redirect with its cookies (P8.5 D2).
      if (out.body === undefined) res.writeHead(out.status, { 'cache-control': 'no-store', ...out.headers }).end(out.text ?? '');
      else send(res, out.status, out.body);
    } catch (e) {
      const f = failure(e);
      if (f.status === STATUS.internal) deps.log({ event: 'api.error', route: label, message: (e as Error).message });
      send(res, f.status, f.body);
    }
  }

  return createServer((req, res) => void serve(req, res));
}
