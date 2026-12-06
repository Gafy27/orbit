import { createHash, createHmac, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ApiError, notFound } from './api_error.ts';
import { OrbitError } from './error.ts';
import { exchangeCode } from './grant.ts';
import { httpClient } from './http.ts';
import { bodyOf, type Document, readDocuments, specHash } from './manifest.ts';
import { providerOf, type Client } from './providers.ts';
import { openSecret, sealSecret } from './secrets.ts';
import { ACCOUNT_VISIBILITY, identifier, TENANT_OWNER, WEBHOOK_EVENTS } from './service_schema.ts';
import type { AccountView, ServiceStore, SyncRow } from './service_pg.ts';
import { secureUrl } from './schema.ts';
import type { Key } from './vault.ts';

// P8.5, P8.7. Connect for host applications. A host's backend mints a connect token for one of its members (P8.5 D1). The
// member's browser visits Orbit's hosted pages (D2). The account is stored under the owner the host named, or shared with the
// tenant (P8.7 D2). A sync is a job with that owner (P8.5 D3). Removing an account stops its syncs (D6). Events reach the host
// as signed webhooks (D5).

// The timings, each with its default in this one schema. The code reads the parsed values and names no number.
const hostPolicy = z.object({
  tokenTtlMs: z.number().int().positive().default(15 * 60_000), // P8.5 D1: a connect token lives 15 minutes and is used once
  consentTtlMs: z.number().int().positive().default(15 * 60_000), // the time between the start page and the callback
  webhookWindowMs: z.number().int().positive().default(24 * 3600_000), // P8.5 D5: a delivery is retried for 24 hours, then abandoned
  backoffBaseMs: z.number().int().positive().default(30_000),
  backoffCapMs: z.number().int().positive().default(3600_000),
  webhookTickMs: z.number().int().positive().default(5_000),
  webhookBatch: z.number().int().positive().default(20),
  httpTimeoutMs: z.number().int().positive().default(10_000),
});
const POLICY = hostPolicy.parse({});

const COOKIE = 'orbit_connect';
const GENERIC = 'This link cannot be used. Start the connection again from the application.';

// ---- the wire: every request body and query is a zod schema, and the schemas are the only place their rules live ------------

export const accountId = z.string().regex(/^acct_[A-Za-z0-9_-]+$/, 'an acct_ id');
// P8.7 D1: the member id the host chooses. The tenant's shared owner is reserved, so no member can take it.
const owner = z
  .string()
  .min(1)
  .max(512)
  .refine((o) => o !== TENANT_OWNER, `"${TENANT_OWNER}" is reserved for accounts shared with the tenant`);
const origin = secureUrl.transform((u) => new URL(u).origin);

// P8.5 D1, P8.7 D4: the host names the owner and the visibility. The browser carries only the token, which holds both.
export const connectTokenBody = z.strictObject({
  owner,
  integration: identifier,
  redirect_to: secureUrl,
  visibility: z.enum(ACCOUNT_VISIBILITY).default('member'),
});

const schedule = z.union([z.strictObject({ interval: z.string().min(1) }), z.strictObject({ cron: z.string().min(1) })]);
export const syncBody = z.strictObject({
  owner,
  account: accountId,
  // A source's settings, as a manifest connection takes them: its `type` and the fields of that connector. The account is named once.
  source: z.looseObject({ type: z.string().min(1) }).refine((s) => !('account' in s), 'name the account in account, not in source'),
  destination: identifier,
  schedule,
});

export const tenantBody = z
  .strictObject({
    allowed_redirects: z.array(origin).max(50).default([]), // the return origins a host may name (P8.5 D1)
    webhook_url: secureUrl.nullable().default(null), // P8.5 D5
    webhook_secret: identifier.nullable().default(null), // the name of a stored secret, never its value
  })
  .refine((t) => (t.webhook_url === null) === (t.webhook_secret === null), { message: 'set webhook_url and webhook_secret together', path: ['webhook_secret'] });

export const ownerPage = z.object({ owner, limit: z.coerce.number().int().min(1).max(200).default(50) });
// P8.7 D3: the owner an account call acts for. Absent means the whole tenant, which only an admin key may do (control_api.ts).
export const actingQuery = z.object({ owner: owner.optional() });
// P8.7 D5: removing a member names the member. `dry_run` returns the same list and writes nothing.
export const removeOwnerQuery = z.object({ owner, dry_run: z.stringbool().default(false) });
export const callbackQuery = z.looseObject({ state: z.string().optional(), code: z.string().optional(), error: z.string().optional() });

// D5: a payload carries ids and statuses only. The map is typed by WEBHOOK_EVENTS, so an event cannot be added without a shape.
const payloadOf = {
  'account.dead': z.strictObject({ account: accountId, owner, integration: identifier, reason: z.string() }),
  'account.deleted': z.strictObject({ account: accountId, owner, integration: identifier }),
  'sync.completed': z.strictObject({ sync: identifier, run: z.uuid(), status: z.string() }),
  'sync.failed': z.strictObject({ sync: identifier, run: z.uuid(), status: z.string(), failure_class: z.string().optional() }),
} satisfies Record<(typeof WEBHOOK_EVENTS)[number], z.ZodType>;

export function hookFor<E extends keyof typeof payloadOf>(event: E, data: z.input<(typeof payloadOf)[E]>): { event: E; payload: Record<string, unknown> } {
  const schema: z.ZodType = payloadOf[event];
  return { event, payload: schema.parse(data) as Record<string, unknown> };
}

// ---- deps ------------------------------------------------------------------------------------------------------------------

export type HostStore = Pick<
  ServiceStore,
  | 'get'
  | 'getSecret'
  | 'tenant'
  | 'setTenant'
  | 'insertConnectToken'
  | 'redeemConnectToken'
  | 'insertAttempt'
  | 'claimAttempt'
  | 'finishAttempt'
  | 'findAccount'
  | 'upsertAccount'
  | 'addAccountEvent'
  | 'getAccount'
  | 'listAccounts'
  | 'accountBlob'
  | 'deleteAccount'
  | 'unlinkConnector'
  | 'pauseOwnerSyncs'
  | 'createSync'
  | 'listSyncs'
  | 'getSync'
  | 'deleteSync'
  | 'claimDeliveries'
  | 'markDelivered'
  | 'retryDelivery'
  | 'abandonDelivery'
>;
export type Log = (event: Record<string, unknown>) => void;
export interface HostDeps {
  store: HostStore;
  ring: () => { active: Key; all: Key[] };
  publicUrl: string | undefined; // ORBIT_PUBLIC_URL: every hosted page and redirect URI is built from it
  fetch?: typeof fetch;
  log: Log;
}

// What a route returns: JSON, or a page or redirect for a browser (`text` and `headers`).
export type Out = { status: number; body?: unknown; text?: string; headers?: Record<string, string> };

// ---- small helpers ---------------------------------------------------------------------------------------------------------

const ok = (body: unknown, status = 200): Out => ({ status, body });
const page = (status: number, text: string): Out => ({ status, text, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
const invalid = (message: string) => new ApiError('invalid', message);
const found = <T>(v: T | null): T => {
  if (v === null) throw notFound();
  return v;
};
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const random = (n = 32): string => randomBytes(n).toString('base64url');
const hex = (n: number): string => randomBytes(n).toString('hex');
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const challengeOf = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');
const cookieFor = (value: string) => `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=${POLICY.consentTtlMs / 1000}`;
const endCookie = `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/connect; Max-Age=0`;
export const browserCookie = (header: string | undefined): string | undefined =>
  (header ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

function keysOf(d: HostDeps) {
  try {
    return d.ring();
  } catch (e) {
    throw new ApiError('unavailable', errorText(e)); // the message names the variable, never a value
  }
}

function publicBase(d: HostDeps): string {
  if (d.publicUrl === undefined) throw new ApiError('unavailable', 'ORBIT_PUBLIC_URL is not set; the hosted connect pages need it');
  return d.publicUrl;
}
const callbackOf = (d: HostDeps): string => `${publicBase(d)}/connect/callback`;

// A stored secret's value, opened for this one use and never returned by a route (P8.4 D3).
async function secretValue(d: HostDeps, tenant: string, name: string): Promise<string> {
  const stored = found(await d.store.getSecret(tenant, name));
  try {
    return openSecret(keysOf(d).all, tenant, name, stored.blob);
  } catch (e) {
    throw new ApiError('unavailable', errorText(e));
  }
}

type Integration = Extract<Document, { kind: 'Integration' }>;
async function integrationOf(d: HostDeps, tenant: string, name: string): Promise<Integration> {
  const doc = await d.store.get('integrations', tenant, name);
  if (doc?.kind !== 'Integration') throw invalid(`integration ${name} is not stored`);
  return doc;
}
async function clientOf(d: HostDeps, tenant: string, doc: Integration): Promise<Client> {
  return { id: doc.spec.client_id, secret: await secretValue(d, tenant, doc.spec.client_secret.secret) };
}

// ---- P8.5 D1, P8.7 D4: a connect token, minted by the host's backend for one owner (POST /v1/connect/tokens) ------------------

export async function mintConnectToken(d: HostDeps, tenant: string, b: z.output<typeof connectTokenBody>): Promise<Out> {
  const base = publicBase(d);
  const doc = await integrationOf(d, tenant, b.integration);
  if (b.visibility === 'tenant' && !doc.spec.allow_tenant_shared) {
    throw invalid(`integration ${b.integration} does not allow tenant-shared accounts (allow_tenant_shared is false)`);
  }
  const settings = await d.store.tenant(tenant);
  const from = new URL(b.redirect_to).origin;
  if (settings === null || !settings.allowed_redirects.includes(from)) {
    throw invalid(`redirect_to ${from} is not an allowed origin for this tenant (PUT /v1/tenant)`);
  }
  const token = `orct_${random()}`;
  const expires = new Date(Date.now() + POLICY.tokenTtlMs);
  // Only the hash is kept. The owner and visibility are fixed here; the browser later carries the token and nothing it could change.
  await d.store.insertConnectToken(tenant, {
    token_hash: sha(token),
    owner: b.owner,
    integration: b.integration,
    visibility: b.visibility,
    redirect_to: b.redirect_to,
    expires_at: expires,
  });
  return ok({ token, connect_url: `${base}/connect/${token}`, expires_at: expires.toISOString() }, 201);
}

// ---- P8.5 D2: the hosted pages. GET /connect/{token} starts a consent; GET /connect/callback finishes it. -----------------------

// The token is consumed by this request. It leads to the provider, with a browser cookie that the callback must also carry.
export async function startConsent(d: HostDeps, token: string): Promise<Out> {
  const claim = await d.store.redeemConnectToken(sha(token));
  if (claim === null) return page(400, GENERIC);
  const tenant = claim.tenant_id;
  try {
    const doc = await integrationOf(d, tenant, claim.integration);
    const adapter = providerOf(doc.spec.provider);
    const client = await clientOf(d, tenant, doc);
    const state = random();
    const browser = random();
    const verifier = adapter.pkce ? random() : undefined;
    const stateHash = sha(state);
    await d.store.insertAttempt(tenant, {
      connect_token_id: claim.id,
      integration: claim.integration,
      state_hash: stateHash,
      browser_hash: sha(browser),
      verifier_blob: verifier === undefined ? null : sealSecret(keysOf(d).active, tenant, `attempt:${stateHash}`, verifier),
      expires_at: new Date(Date.now() + POLICY.consentTtlMs),
    });
    const url = adapter.authorize({
      client,
      redirect: callbackOf(d),
      scopes: doc.spec.scopes,
      state,
      challenge: verifier === undefined ? undefined : challengeOf(verifier),
    });
    return { status: 302, text: '', headers: { Location: url.href, 'Set-Cookie': cookieFor(browser), 'Cache-Control': 'no-store' } };
  } catch (e) {
    d.log({ event: 'connect', outcome: 'error', where: 'start', message: errorText(e) });
    return page(400, GENERIC);
  }
}

// The provider sends the person back here. The state finds the attempt, the cookie proves the browser, and the attempt is claimed
// once, so a replay finds nothing. The person is then sent to the host's return address with the account id, or an outcome.
export async function finishConsent(d: HostDeps, q: z.output<typeof callbackQuery>, browser: string | undefined): Promise<Out> {
  if (q.state === undefined || browser === undefined) return page(400, GENERIC);
  const stateHash = sha(q.state);
  const a = await d.store.claimAttempt(stateHash, sha(browser));
  if (a === null) return page(400, GENERIC);
  const tenant = a.tenant_id;
  const back = (params: Record<string, string>): Out => {
    const to = new URL(a.redirect_to);
    for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
    return { status: 302, text: '', headers: { Location: to.href, 'Set-Cookie': endCookie, 'Cache-Control': 'no-store' } };
  };
  const fail = async (outcome: 'denied' | 'error'): Promise<Out> => {
    await d.store.finishAttempt(a.id, 'failed', null);
    return back({ outcome });
  };
  if (q.error !== undefined) return fail('denied');
  if (q.code === undefined) return fail('error');

  try {
    const doc = await integrationOf(d, tenant, a.integration);
    const client = await clientOf(d, tenant, doc);
    const keys = keysOf(d);
    const verifier = a.verifier_blob === null ? undefined : openSecret(keys.all, tenant, `attempt:${stateHash}`, a.verifier_blob);
    const { tokens, subject } = await exchangeCode(
      doc.spec.provider,
      client,
      doc.spec.scopes,
      httpClient({ label: `${doc.spec.provider} consent`, fetch: d.fetch }),
      { code: q.code, verifier, redirect: callbackOf(d) },
      'start the connection again',
    );
    // P8.7 D2: a tenant-shared account has the tenant's owner, and the member who connected it is kept as its connector (audit).
    // D1, P6.8 D3: the same person for the same owner joins the account they already have; a new one gets a new id.
    const owner = a.visibility === 'tenant' ? TENANT_OWNER : a.owner;
    const id = (await d.store.findAccount(tenant, a.integration, owner, subject.id)) ?? `acct_${random(16)}`;
    const saved = await d.store.upsertAccount(tenant, {
      id,
      integration: a.integration,
      owner,
      visibility: a.visibility,
      connected_by: a.owner,
      subject_id: subject.id,
      subject_label: subject.label,
      scopes: doc.spec.scopes,
      key_id: keys.active.kid,
      token_blob: sealSecret(keys.active, tenant, id, tokens.refresh_token),
    });
    if (saved === null) throw new OrbitError('state', 'the account changed while it was connecting; start the connection again');
    await d.store.addAccountEvent(tenant, {
      account_id: saved.id,
      owner,
      connected_by: a.owner,
      integration: a.integration,
      kind: saved.created ? 'connected' : 'reconnected',
    });
    await d.store.finishAttempt(a.id, 'completed', saved.id);
    return back({ account: saved.id });
  } catch (e) {
    d.log({ event: 'connect', outcome: 'error', where: 'callback', message: errorText(e) });
    return fail('error');
  }
}

// ---- P8.5 D2, D6, P8.7 D2, D3, D5: accounts ----------------------------------------------------------------------------------

const accountOut = (a: AccountView) => ({
  id: a.id,
  integration: a.integration,
  owner: a.owner,
  visibility: a.visibility,
  connected_by: a.connected_by, // audit only; never used for access (P8.7 D2)
  subject: { label: a.subject_label }, // the label is personal data: it goes to the host and is never logged
  scopes: a.scopes,
  status: a.status,
  reason: a.reason,
  connected_at: a.connected_at.toISOString(),
  refreshed_at: a.refreshed_at.toISOString(),
});

// `owner` null is the whole tenant. Only an admin key gets that (control_api.ts), and the store filters by the owner otherwise.
export async function listAccounts(d: HostDeps, tenant: string, owner: string | null): Promise<Out> {
  return ok({ items: (await d.store.listAccounts(tenant, owner)).map(accountOut) });
}

export async function getAccount(d: HostDeps, tenant: string, id: string, owner: string | null): Promise<Out> {
  return ok(accountOut(found(await d.store.getAccount(tenant, id, owner))));
}

// Revokes the refresh token at the provider, where the provider documents a revoke. A provider that cannot confirm the revoke
// stops the delete, so nothing is forgotten while the grant still lives.
async function revokeAtProvider(d: HostDeps, tenant: string, a: AccountView): Promise<'revoked' | 'already_revoked' | 'not_supported'> {
  const doc = await integrationOf(d, tenant, a.integration);
  const adapter = providerOf(doc.spec.provider);
  if (adapter.revoke === undefined) return 'not_supported';
  const blob = found(await d.store.accountBlob(tenant, a.id));
  let refresh: string;
  try {
    refresh = openSecret(keysOf(d).all, tenant, a.id, blob.token_blob);
  } catch (e) {
    throw new ApiError('unavailable', errorText(e));
  }
  const req = adapter.revoke(refresh);
  const reply = await (d.fetch ?? fetch)(req.url, { ...req.init, signal: AbortSignal.timeout(POLICY.httpTimeoutMs) }).catch(() => undefined);
  if (reply === undefined) throw new ApiError('unavailable', 'the provider did not answer the revoke; nothing was deleted, so try again');
  if (reply.ok) return 'revoked';
  if (reply.status === 400) return 'already_revoked'; // the provider says the token is already invalid
  throw new ApiError('unavailable', `the provider refused the revoke (HTTP ${reply.status}); nothing was deleted`);
}

// Revoke, then delete. The delete also stops the syncs that used the account, and queues the event.
async function removeOne(d: HostDeps, tenant: string, a: AccountView): Promise<{ provider: string; paused_syncs: number }> {
  const provider = await revokeAtProvider(d, tenant, a);
  const out = await d.store.deleteAccount(tenant, a.id, {
    owner: a.owner,
    integration: a.integration,
    hook: hookFor('account.deleted', { account: a.id, owner: a.owner, integration: a.integration }),
  });
  if (out.deleted === 0) throw notFound();
  return { provider, paused_syncs: out.paused };
}

export async function removeAccount(d: HostDeps, tenant: string, id: string, owner: string | null): Promise<Out> {
  const a = found(await d.store.getAccount(tenant, id, owner));
  return ok({ deleted: id, ...(await removeOne(d, tenant, a)) });
}

// P8.7 D5: a member's removal. Their own accounts are revoked and deleted, and all their syncs stop. A tenant-shared account they
// connected stays, and loses them as its connector. `dry_run` returns the same list and changes nothing.
export async function removeOwnerAccounts(d: HostDeps, tenant: string, q: z.output<typeof removeOwnerQuery>): Promise<Out> {
  const visible = await d.store.listAccounts(tenant, q.owner);
  const own = visible.filter((a) => a.owner === q.owner);
  const shared = visible.filter((a) => a.visibility === 'tenant' && a.connected_by === q.owner);
  const item = (a: AccountView, action: string) => ({ account: a.id, integration: a.integration, action });
  if (q.dry_run) {
    return ok({ owner: q.owner, dry_run: true, items: [...own.map((a) => item(a, 'delete')), ...shared.map((a) => item(a, 'unlink'))] });
  }
  const items: unknown[] = [];
  let paused = 0;
  for (const a of own) {
    const removed = await removeOne(d, tenant, a); // stops the syncs that used this account
    items.push({ ...item(a, 'deleted'), provider: removed.provider });
    paused += removed.paused_syncs;
  }
  for (const a of shared) items.push(item(a, 'unlinked'));
  await d.store.unlinkConnector(tenant, q.owner);
  paused += await d.store.pauseOwnerSyncs(tenant, q.owner); // every other sync this member owns
  return ok({ owner: q.owner, dry_run: false, items, paused_syncs: paused });
}

// ---- P8.5 D3, P8.7 D2: a sync is a job with an owner (POST /v1/syncs) -------------------------------------------------------

const scheduleSpec = (s: z.output<typeof schedule>) => ('interval' in s ? { interval: s.interval } : { schedule: s.cron });

// The sync's source is a connection that names the account, and its job is an ordinary job with the owner set. Both documents
// go through the manifest's own checks, so a sync accepts exactly what `orbit apply` would accept.
export async function createSync(d: HostDeps, tenant: string, b: z.output<typeof syncBody>): Promise<Out> {
  // P8.7 D2: the account must be this owner's, or shared with the tenant. Otherwise it is not found at all.
  const a = found(await d.store.getAccount(tenant, b.account, b.owner));
  if (a.status !== 'active') throw invalid(`account ${a.id} is ${a.status}; connect it again before syncing`);
  const dest = await d.store.get('connections', tenant, b.destination);
  if (dest?.kind !== 'Connection' || dest.role !== 'destination') throw invalid(`${b.destination} is not a destination connection`);

  const name = `sync_${hex(8)}`;
  const source = `${name}_source`;
  const { docs, problems } = readDocuments(
    [
      { kind: 'Connection', name: source, role: 'source', spec: { ...b.source, account: b.account } },
      { kind: 'Job', name, spec: { source: { connection: source }, target: { connection: b.destination }, ...scheduleSpec(b.schedule) } },
    ],
    (i) => (i === 0 ? 'source' : 'sync'),
  );
  if (problems.length > 0) throw invalid(problems.join('\n'));
  const [conn, job] = docs;
  if (conn?.kind !== 'Connection' || job?.kind !== 'Job') throw new ApiError('internal', 'a sync document did not validate');

  await d.store.createSync(tenant, {
    owner: b.owner,
    name,
    source: { name: source, type: conn.spec.type, account: b.account, spec: conn.spec },
    job: { spec: job.spec, spec_hash: specHash(bodyOf(job)) },
  });
  return ok({ sync: name, owner: b.owner, account: b.account, destination: b.destination, enabled: true }, 201);
}

const syncOut = (r: SyncRow) => ({
  sync: r.name,
  owner: r.owner,
  account: r.account_id,
  destination: r.spec.target,
  schedule: r.spec.interval ?? r.spec.schedule ?? null,
  enabled: r.enabled,
  paused_reason: r.paused_reason,
  next_run_at: r.next_run_at?.toISOString() ?? null,
  created_at: r.created_at.toISOString(),
});

export async function listSyncs(d: HostDeps, tenant: string, q: z.output<typeof ownerPage>): Promise<Out> {
  return ok({ items: (await d.store.listSyncs(tenant, q.owner, q.limit)).map(syncOut) });
}

export async function getSync(d: HostDeps, tenant: string, name: string): Promise<Out> {
  return ok(syncOut(found(await d.store.getSync(tenant, name))));
}

export async function deleteSync(d: HostDeps, tenant: string, name: string): Promise<Out> {
  if (!(await d.store.deleteSync(tenant, name))) throw notFound();
  return ok({ deleted: name });
}

// ---- the tenant's settings (P8.5 D1 return origins, D5 webhook) ------------------------------------------------------------

export async function setTenant(d: HostDeps, tenant: string, b: z.output<typeof tenantBody>): Promise<Out> {
  if (b.webhook_secret !== null && (await d.store.getSecret(tenant, b.webhook_secret)) === null) {
    throw invalid(`webhook_secret: no stored secret ${b.webhook_secret}; store it with PUT /v1/secrets/{name} first`);
  }
  await d.store.setTenant(tenant, { allowed_redirects: b.allowed_redirects, webhook_url: b.webhook_url, webhook_secret: b.webhook_secret });
  return ok(b);
}

// ---- P8.5 D5: signed webhooks -----------------------------------------------------------------------------------------------

// `Orbit-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, the same shape the host verifies with its secret.
export const signature = (secret: string, t: number, body: string): string =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

const backoffMs = (attempts: number): number => Math.min(POLICY.backoffBaseMs * 2 ** attempts, POLICY.backoffCapMs);

// Sends the due deliveries once. Returns how many it looked at. A failure is retried with backoff until the window closes.
export async function deliverWebhooks(d: HostDeps): Promise<number> {
  const due = await d.store.claimDeliveries(POLICY.webhookBatch);
  for (const row of due) {
    if (row.webhook_url === null || row.webhook_secret === null || Date.now() - row.created_at.getTime() > POLICY.webhookWindowMs) {
      await d.store.abandonDelivery(row.id);
      continue;
    }
    try {
      const secret = await secretValue(d, row.tenant_id, row.webhook_secret);
      const body = JSON.stringify({ id: row.id, event: row.event, created_at: row.created_at.toISOString(), data: row.payload });
      const reply = await (d.fetch ?? fetch)(row.webhook_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Orbit-Event': row.event,
          'Orbit-Delivery': row.id,
          'Orbit-Signature': signature(secret, Math.floor(Date.now() / 1000), body),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(POLICY.httpTimeoutMs),
      });
      if (reply.ok) await d.store.markDelivered(row.id);
      else await d.store.retryDelivery(row.id, new Date(Date.now() + backoffMs(row.attempts)));
    } catch (e) {
      d.log({ event: 'warning', message: `webhook ${row.id} (${row.event}) was not delivered: ${errorText(e)}` });
      await d.store.retryDelivery(row.id, new Date(Date.now() + backoffMs(row.attempts)));
    }
  }
  return due.length;
}

// The loop `orbit api` runs until it stops. An error ends one pass, never the loop.
export async function runWebhooks(d: HostDeps, stop: AbortSignal): Promise<void> {
  while (!stop.aborted) {
    await deliverWebhooks(d).catch((e: unknown) => d.log({ event: 'warning', message: `webhooks: ${errorText(e)}` }));
    await delay(POLICY.webhookTickMs, undefined, { signal: stop }).catch(() => {});
  }
}
