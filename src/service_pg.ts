import type { Client } from 'pg';
import { z } from 'zod';
import type { Json } from './source.ts';
import { OrbitError } from './error.ts';
import { bodyOf, type Document, RESOURCE_KINDS, RESOURCES, type Resource, specHash } from './manifest.ts';
import { ACCOUNT_VISIBILITY, API_KEY_SCOPES, identifier, RUN_FINAL } from './service_schema.ts';
import { DEFAULT_SCHEMA, schemaName } from './vault_pg.ts';

// P8.1 D2–D5: the service's data access. Every function takes the tenant id, which the caller took from its authenticated key,
// and filters on it (D3). Another tenant's row is "not found", the same as a row that does not exist.

// The one part of pg the store uses. A Client or a Pool both satisfy it.
export type Db = Pick<Client, 'query'>;

const uuid = z.uuid();
const json = z.json();

// D5: the P3.1 summary line, as the run record keeps it.
export const runOutcome = z.object({
  status: z.enum(RUN_FINAL),
  exit_code: z.number().int().min(0).max(3),
  failure_class: z.string().min(1).optional(),
  summary: z.record(z.string(), json),
});
export type RunOutcome = z.infer<typeof runOutcome>;

const runRow = z.object({
  id: uuid,
  job_name: z.string(),
  status: z.string(),
  exit_code: z.number().nullable(),
  failure_class: z.string().nullable(),
  summary: z.record(z.string(), json).nullable(),
  started_at: z.date().nullable(),
  finished_at: z.date().nullable(),
});
export type RunRow = z.infer<typeof runRow>;

// P8.6 D1: a job the claim took. Its lease is the worker's, and `run_id` is the run row that worker must finish.
const claim = z.object({
  tenant_id: uuid,
  job: z.string(),
  spec: z.record(z.string(), json),
  due: z.date().nullable(),
  failures: z.coerce.number(),
  run_id: uuid,
});
export type Claim = z.output<typeof claim>;

// P8.2 D1: the named resources are one table each, keyed by (tenant_id, name). Secrets are the one other table the API removes from.
export const KINDS = RESOURCES;
export type Table = Resource | 'secrets';

export type ApiKeyRow = { id: string; tenant_id: string; hash: string; scopes: string[] };
export type Row = Record<string, unknown>;

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x) && !(x instanceof Date);

// P8.6 D1: a job with an interval or a schedule is due when it is stored; the worker moves it after each run. A manual job never is.
const isScheduled = (spec: Record<string, unknown>): boolean => spec.interval !== undefined || spec.schedule !== undefined;

// The stored row as the document it was written from (P8.3 D2). `get` and `list` return documents; apply compares them.
export function documentOf(resource: Resource, row: Row): Document {
  const name = String(row.name);
  const kind = RESOURCE_KINDS[resource];
  if (resource === 'jobs') return { kind, name, spec: row.spec } as Document;
  if (resource === 'connections') return { kind, name, role: row.role, spec: row.spec } as Document;
  return {
    kind,
    name,
    spec: {
      provider: row.provider,
      client_id: row.client_id,
      client_secret: { secret: row.client_secret },
      scopes: row.scopes,
      redirect_uris: row.redirect_uris,
      allow_tenant_shared: row.allow_tenant_shared,
    },
  } as Document;
}

// Each kind's columns. The one place a document becomes a row.
function columnsOf(d: Document): { table: Table; cols: Record<string, unknown> } {
  switch (d.kind) {
    case 'Job':
      return {
        table: 'jobs',
        cols: { spec: d.spec, spec_hash: specHash(bodyOf(d)), next_run_at: isScheduled(d.spec) ? new Date() : null },
      };
    case 'Connection':
      // P8.4 D5: the account a connection names is also a column, so the database holds the reference to a real account.
      return { table: 'connections', cols: { role: d.role, type: d.spec.type, spec: d.spec, account_id: d.spec.account ?? null } };
    case 'Integration':
      return {
        table: 'integrations',
        cols: {
          provider: d.spec.provider,
          client_id: d.spec.client_id,
          client_secret: d.spec.client_secret.secret,
          scopes: d.spec.scopes,
          redirect_uris: d.spec.redirect_uris,
          allow_tenant_shared: d.spec.allow_tenant_shared,
        },
      };
  }
}

// P8.5: the rows the host-facing store returns. Tokens and sealed values are read only where a route needs them, and never sent.
export const tenantSettings = z.object({
  allowed_redirects: z.array(z.string()),
  webhook_url: z.string().nullable(),
  webhook_secret: z.string().nullable(), // the name of a stored secret, never its value
});
export type TenantSettings = z.output<typeof tenantSettings>;

const connectToken = z.object({ id: uuid, tenant_id: uuid, owner: z.string(), integration: z.string(), redirect_to: z.string() });
export type ConnectToken = z.output<typeof connectToken>;

const attempt = z.object({
  id: uuid,
  tenant_id: uuid,
  integration: z.string(),
  owner: z.string(),
  redirect_to: z.string(),
  visibility: z.enum(ACCOUNT_VISIBILITY),
  verifier_blob: z.instanceof(Buffer).nullable(),
});
export type Attempt = z.output<typeof attempt>;

const accountView = z.object({
  id: z.string(),
  integration: z.string(),
  owner: z.string(),
  visibility: z.enum(ACCOUNT_VISIBILITY),
  connected_by: z.string().nullable(), // audit: the member who connected it. Never used for access (P8.7 D2)
  subject_id: z.string(),
  subject_label: z.string(),
  scopes: z.array(z.string()),
  status: z.enum(['active', 'dead', 'disabled']),
  reason: z.string().nullable(),
  connected_at: z.date(),
  refreshed_at: z.date(),
});
export type AccountView = z.output<typeof accountView>;
const ACCOUNT_COLUMNS = `id, integration, owner, visibility, connected_by, subject_id, subject_label, scopes, status, reason, connected_at, refreshed_at`;

const syncRow = z.object({
  name: z.string(),
  owner: z.string(),
  spec: z.record(z.string(), json),
  enabled: z.boolean(),
  paused_reason: z.string().nullable(),
  next_run_at: z.date().nullable(),
  created_at: z.date(),
  account_id: z.string().nullable(),
});
export type SyncRow = z.output<typeof syncRow>;

const SYNC_COLUMNS = `j.name, j.owner, j.spec, j.enabled, j.paused_reason, j.next_run_at, j.created_at, c.account_id`;
const SYNC_FROM = (s: string) =>
  `from "${s}".jobs j left join "${s}".connections c on c.tenant_id = j.tenant_id and c.name = j.spec->'source'->>'connection'`;

const delivery = z.object({
  id: uuid,
  tenant_id: uuid,
  event: z.string(),
  payload: z.record(z.string(), json),
  attempts: z.coerce.number(),
  created_at: z.date(),
  webhook_url: z.string().nullable(),
  webhook_secret: z.string().nullable(),
});
export type Delivery = z.output<typeof delivery>;

export function serviceStore(c: Db, schema: string = DEFAULT_SCHEMA) {
  const s = schemaName.parse(schema);
  const t = (table: string) => `"${s}".${table}`;

  return {
    // Not tenant-scoped: creating a tenant is the operator's act, and it is what the scoping is for.
    async createTenant(name: string): Promise<string> {
      const r = await c.query(`insert into ${t('tenants')} (name) values ($1) returning id`, [identifier.parse(name)]);
      return z.object({ id: uuid }).parse(r.rows[0]).id;
    },

    // P8.2 D2: a key is stored as a hash, found by its prefix. The token itself is never stored.
    async createKey(tenant: string, key: { name: string; prefix: string; hash: string; scopes: string[] }): Promise<void> {
      const scopes = z.array(z.enum(API_KEY_SCOPES)).min(1).parse(key.scopes);
      await c.query(
        `insert into ${t('api_keys')} (tenant_id, name, prefix, hash, scopes) values ($1, $2, $3, $4, $5)`,
        [uuid.parse(tenant), identifier.parse(key.name), key.prefix, key.hash, scopes],
      );
    },

    async keyByPrefix(prefix: string): Promise<ApiKeyRow | null> {
      const r = await c.query(`select id, tenant_id, hash, scopes from ${t('api_keys')} where prefix = $1 and revoked_at is null`, [prefix]);
      return r.rows.length === 0 ? null : (r.rows[0] as ApiKeyRow);
    },

    async touchKey(id: string): Promise<void> {
      await c.query(`update ${t('api_keys')} set last_used_at = now() where id = $1`, [uuid.parse(id)]);
    },

    // P8.3 D4: a document is written by an upsert on (tenant, name). Applying the same document twice leaves one row.
    async putDocument(tenant: string, d: Document): Promise<void> {
      const { table, cols } = columnsOf(d);
      const names = Object.keys(cols);
      const values = names.map((n) => (isPlain(cols[n]) ? JSON.stringify(cols[n]) : cols[n]));
      const holes = names.map((n, i) => `$${i + 3}${isPlain(cols[n]) ? '::jsonb' : ''}`);
      // Only jobs and connections keep an updated_at (P8.1 D1); integrations have only created_at.
      const touched = table === 'integrations' ? '' : ', updated_at = now()';
      await c.query(
        `insert into ${t(table)} (tenant_id, name, ${names.join(', ')}) values ($1, $2, ${holes.join(', ')})
         on conflict (tenant_id, name) do update set ${names.map((n) => `${n} = excluded.${n}`).join(', ')}${touched}`,
        [uuid.parse(tenant), identifier.parse(d.name), ...values],
      );
    },

    // P8.2: the named resources, one generic path. The table comes from the manifest kinds, never from a request.
    async list(resource: Resource, tenant: string, limit: number): Promise<Document[]> {
      const r = await c.query(
        `select * from ${t(resource)} where tenant_id = $1 order by created_at desc, name limit $2`,
        [uuid.parse(tenant), limit],
      );
      return r.rows.map((row) => documentOf(resource, row));
    },

    async get(resource: Resource, tenant: string, name: string): Promise<Document | null> {
      const r = await c.query(`select * from ${t(resource)} where tenant_id = $1 and name = $2`, [uuid.parse(tenant), identifier.parse(name)]);
      return r.rows.length === 0 ? null : documentOf(resource, r.rows[0]);
    },

    async remove(table: Table, tenant: string, name: string): Promise<boolean> {
      const r = await c.query(`delete from ${t(table)} where tenant_id = $1 and name = $2`, [uuid.parse(tenant), identifier.parse(name)]);
      return (r.rowCount ?? 0) > 0;
    },

    // P8.4 D2: a secret is stored sealed (secrets.ts). Its value is never read back through this store.
    async putSecret(tenant: string, name: string, keyId: string, blob: Buffer): Promise<void> {
      await c.query(
        `insert into ${t('secrets')} (tenant_id, name, key_id, blob) values ($1, $2, $3, $4)
         on conflict (tenant_id, name) do update set key_id = excluded.key_id, blob = excluded.blob, updated_at = now()`,
        [uuid.parse(tenant), identifier.parse(name), keyId, blob],
      );
    },

    // P8.4 D2, D4: the sealed value, for the run's resolver alone. Never returned by a route.
    async getSecret(tenant: string, name: string): Promise<{ key_id: string; blob: Buffer } | null> {
      const r = await c.query(`select key_id, blob from ${t('secrets')} where tenant_id = $1 and name = $2`, [uuid.parse(tenant), identifier.parse(name)]);
      return r.rows.length === 0 ? null : z.object({ key_id: z.string(), blob: z.instanceof(Buffer) }).parse(r.rows[0]);
    },

    // P8.4 D5: an account's status in this tenant, or null when there is none. No token, no subject.
    async accountStatus(tenant: string, id: string): Promise<{ status: string; reason: string | null } | null> {
      const r = await c.query(`select status, reason from ${t('accounts')} where tenant_id = $1 and id = $2`, [uuid.parse(tenant), id]);
      return r.rows.length === 0 ? null : z.object({ status: z.string(), reason: z.string().nullable() }).parse(r.rows[0]);
    },

    // P8.4 D3: names, key ids and times. No value, and no blob.
    async listSecrets(tenant: string): Promise<{ name: string; key_id: string; updated_at: Date }[]> {
      const r = await c.query(`select name, key_id, updated_at from ${t('secrets')} where tenant_id = $1 order by name`, [uuid.parse(tenant)]);
      return z.array(z.object({ name: z.string(), key_id: z.string(), updated_at: z.date() })).parse(r.rows);
    },

    // P8.2 D1, P8.6 D1: "start now" queues a run; a worker's claim takes it. The job's schedule does not move. False when no such job.
    async requestRun(tenant: string, job: string): Promise<boolean> {
      const r = await c.query(
        `insert into ${t('runs')} (tenant_id, job_name, status)
         select tenant_id, name, 'queued' from ${t('jobs')} where tenant_id = $1 and name = $2 returning id`,
        [uuid.parse(tenant), identifier.parse(job)],
      );
      return (r.rowCount ?? 0) > 0;
    },

    // P8.6 D1, D2: one statement takes up to `limit` due or queued jobs. Each gets the lease, any run still marked running for it is
    // abandoned (its lease had run out), and it starts the oldest queued run or a new one. `for update skip locked` lets two workers
    // claim at once without taking the same job.
    async claimJobs(holder: string, limit: number, leaseMs: number): Promise<Claim[]> {
      const r = await c.query(
        `with due as (
           select j.tenant_id, j.name from ${t('jobs')} j
           where j.enabled and (j.lease_expires_at is null or j.lease_expires_at < now())
             and (j.next_run_at <= now() or exists (
               select 1 from ${t('runs')} q where q.tenant_id = j.tenant_id and q.job_name = j.name and q.status = 'queued'))
           order by j.next_run_at nulls first
           limit $2 for update skip locked),
         leased as (
           update ${t('jobs')} j set lease_holder = $1, lease_expires_at = now() + $3::int * interval '1 millisecond'
           from due where j.tenant_id = due.tenant_id and j.name = due.name
           returning j.tenant_id, j.name, j.spec, j.next_run_at, j.failure_count),
         picked as (
           select l.*,
             (select q.id from ${t('runs')} q where q.tenant_id = l.tenant_id and q.job_name = l.name and q.status = 'queued'
                order by q.created_at, q.id limit 1) as queued_id,
             gen_random_uuid() as new_id
           from leased l),
         abandoned as (
           update ${t('runs')} r set status = 'abandoned', finished_at = now()
           from leased l where r.tenant_id = l.tenant_id and r.job_name = l.name and r.status = 'running'),
         taken as (
           update ${t('runs')} r set status = 'running', started_at = now(), scheduled_for = p.next_run_at
           from picked p where r.id = p.queued_id),
         added as (
           insert into ${t('runs')} (id, tenant_id, job_name, status, started_at, scheduled_for)
           select p.new_id, p.tenant_id, p.name, 'running', now(), p.next_run_at from picked p where p.queued_id is null)
         select tenant_id, name as job, spec, next_run_at as due, failure_count as failures, coalesce(queued_id, new_id) as run_id
         from picked`,
        [holder, limit, leaseMs],
      );
      return z.array(claim).parse(r.rows);
    },

    // P8.6 D2: the holder renews its lease. False means it was taken over: the run must stop.
    async renewLease(tenant: string, job: string, holder: string, leaseMs: number): Promise<boolean> {
      const r = await c.query(
        `update ${t('jobs')} set lease_expires_at = now() + $4::int * interval '1 millisecond'
         where tenant_id = $1 and name = $2 and lease_holder = $3`,
        [uuid.parse(tenant), identifier.parse(job), holder, leaseMs],
      );
      return (r.rowCount ?? 0) > 0;
    },

    // P8.6 D2, D4: a run gives its lease back. A run that ended sets the job's next due time and failure count; an abandoned one
    // (`next` omitted) leaves both as they were, so the job is due again. False when the lease is no longer this holder's.
    async releaseJob(tenant: string, job: string, holder: string, next?: { next_run_at: Date | null; failure_count: number }): Promise<boolean> {
      const r = await c.query(
        `update ${t('jobs')} set lease_holder = null, lease_expires_at = null,
           next_run_at = case when $4::boolean then $5::timestamptz else next_run_at end,
           failure_count = coalesce($6::int, failure_count)
         where tenant_id = $1 and name = $2 and lease_holder = $3`,
        [uuid.parse(tenant), identifier.parse(job), holder, next !== undefined, next?.next_run_at ?? null, next?.failure_count ?? null],
      );
      return (r.rowCount ?? 0) > 0;
    },

    // D4, P8.6 D2: the cursor is written after the destination acknowledged the batch, by the lease holder alone. False when the
    // holder no longer holds the job, and nothing is written. One row per job and collection.
    async saveCheckpoint(tenant: string, job: string, holder: string, cursor: Json, collection = ''): Promise<boolean> {
      const r = await c.query(
        `insert into ${t('checkpoints')} (tenant_id, job_name, collection, cursor)
         select j.tenant_id, j.name, $4::text, $5::jsonb from ${t('jobs')} j
         where j.tenant_id = $1 and j.name = $2 and j.lease_holder = $3
         on conflict (tenant_id, job_name, collection) do update set cursor = excluded.cursor, updated_at = now()`,
        [uuid.parse(tenant), identifier.parse(job), holder, collection, JSON.stringify(json.parse(cursor))],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async loadCheckpoint(tenant: string, job: string, collection = ''): Promise<Json | null> {
      const r = await c.query(
        `select cursor from ${t('checkpoints')} where tenant_id = $1 and job_name = $2 and collection = $3`,
        [uuid.parse(tenant), identifier.parse(job), collection],
      );
      return r.rows.length === 0 ? null : z.object({ cursor: json }).parse(r.rows[0]).cursor;
    },

    // `orbit reset` (D4): every collection's row for the job.
    async resetCheckpoints(tenant: string, job: string): Promise<void> {
      await c.query(`delete from ${t('checkpoints')} where tenant_id = $1 and job_name = $2`, [uuid.parse(tenant), identifier.parse(job)]);
    },

    // D5: a run row at start; its summary and status at the end; each log line as an event.
    async startRun(tenant: string, job: string): Promise<string> {
      const r = await c.query(
        `insert into ${t('runs')} (tenant_id, job_name, status, started_at) values ($1, $2, 'running', now()) returning id`,
        [uuid.parse(tenant), identifier.parse(job)],
      );
      return z.object({ id: uuid }).parse(r.rows[0]).id;
    },

    async finishRun(tenant: string, runId: string, outcome: RunOutcome): Promise<void> {
      const o = runOutcome.parse(outcome);
      const r = await c.query(
        `update ${t('runs')} set status = $3, exit_code = $4, failure_class = $5, summary = $6::jsonb, finished_at = now()
         where tenant_id = $1 and id = $2 and finished_at is null`,
        [uuid.parse(tenant), uuid.parse(runId), o.status, o.exit_code, o.failure_class ?? null, JSON.stringify(o.summary)],
      );
      if ((r.rowCount ?? 0) === 0) throw new OrbitError('state', `run ${runId} is not open in this tenant`);
    },

    // The events are inserted only if the run belongs to the tenant: the join is the check.
    async addRunEvents(tenant: string, runId: string, events: Json[]): Promise<void> {
      const r = await c.query(
        `insert into ${t('run_events')} (run_id, tenant_id, event)
         select r.id, r.tenant_id, e.event from ${t('runs')} r cross join unnest($3::jsonb[]) as e(event)
         where r.id = $1 and r.tenant_id = $2`,
        [uuid.parse(runId), uuid.parse(tenant), events.map((e) => JSON.stringify(json.parse(e)))],
      );
      if (events.length > 0 && (r.rowCount ?? 0) === 0) throw new OrbitError('state', `run ${runId} not found in this tenant`);
    },

    async getRun(tenant: string, runId: string): Promise<RunRow | null> {
      const r = await c.query(
        `select id, job_name, status, exit_code, failure_class, summary, started_at, finished_at
         from ${t('runs')} where tenant_id = $1 and id = $2`,
        [uuid.parse(tenant), uuid.parse(runId)],
      );
      return r.rows.length === 0 ? null : runRow.parse(r.rows[0]);
    },

    // P8.2 D1: newest first. `job` narrows to one job's runs.
    async listRuns(tenant: string, opts: { job?: string; limit: number }): Promise<RunRow[]> {
      const r = await c.query(
        `select id, job_name, status, exit_code, failure_class, summary, started_at, finished_at from ${t('runs')}
         where tenant_id = $1 and ($2::text is null or job_name = $2)
         order by started_at desc nulls last, id limit $3`,
        [uuid.parse(tenant), opts.job ?? null, opts.limit],
      );
      return z.array(runRow).parse(r.rows);
    },

    // P8.2 D1: `after` is the last seq the caller holds, so a poll gets only what is new.
    async runEvents(tenant: string, runId: string, opts: { after?: number; limit?: number } = {}): Promise<{ seq: number; event: Json }[]> {
      const r = await c.query(
        `select seq, event from ${t('run_events')} where tenant_id = $1 and run_id = $2 and seq > $3 order by seq limit $4`,
        [uuid.parse(tenant), uuid.parse(runId), opts.after ?? 0, opts.limit ?? 200],
      );
      return z.array(z.object({ seq: z.coerce.number(), event: json })).parse(r.rows);
    },

    // ---- P8.5: tenant settings (D1 origins, D5 webhook). Written whole by the operator; the secret is a name.
    async tenant(tenant: string): Promise<TenantSettings | null> {
      const r = await c.query(`select allowed_redirects, webhook_url, webhook_secret from ${t('tenants')} where id = $1`, [uuid.parse(tenant)]);
      return r.rows.length === 0 ? null : tenantSettings.parse(r.rows[0]);
    },

    async setTenant(tenant: string, v: TenantSettings): Promise<void> {
      const x = tenantSettings.parse(v);
      await c.query(`update ${t('tenants')} set allowed_redirects = $2, webhook_url = $3, webhook_secret = $4 where id = $1`, [
        uuid.parse(tenant),
        x.allowed_redirects,
        x.webhook_url,
        x.webhook_secret,
      ]);
    },

    // ---- P8.5 D1: a connect token is kept as its hash. Its owner, integration and return address are fixed when it is minted.
    async insertConnectToken(
      tenant: string,
      v: { token_hash: string; owner: string; integration: string; visibility: string; redirect_to: string; expires_at: Date },
    ) {
      await c.query(
        `insert into ${t('connect_tokens')} (tenant_id, token_hash, owner, integration, visibility, redirect_to, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`,
        [uuid.parse(tenant), v.token_hash, v.owner, v.integration, v.visibility, v.redirect_to, v.expires_at],
      );
    },

    // Single use: the update matches only a token that is unused and unexpired, so two requests cannot both win.
    async redeemConnectToken(tokenHash: string): Promise<ConnectToken | null> {
      const r = await c.query(
        `update ${t('connect_tokens')} set used_at = now() where token_hash = $1 and used_at is null and expires_at > now()
         returning id, tenant_id, owner, integration, redirect_to`,
        [tokenHash],
      );
      return r.rows.length === 0 ? null : connectToken.parse(r.rows[0]);
    },

    // ---- P8.5 D2: an attempt is found by its state and proved by the browser's cookie. The PKCE verifier is sealed while it waits.
    async insertAttempt(
      tenant: string,
      v: { connect_token_id: string; integration: string; state_hash: string; browser_hash: string; verifier_blob: Buffer | null; expires_at: Date },
    ): Promise<void> {
      await c.query(
        `insert into ${t('connect_attempts')} (tenant_id, connect_token_id, integration, state, state_hash, browser_hash, verifier_blob, expires_at)
         values ($1, $2, $3, 'pending', $4, $5, $6, $7)`,
        [uuid.parse(tenant), uuid.parse(v.connect_token_id), v.integration, v.state_hash, v.browser_hash, v.verifier_blob, v.expires_at],
      );
    },

    // The callback claims an attempt once: its state and browser must match, it must be pending, unexpired and unclaimed.
    async claimAttempt(stateHash: string, browserHash: string): Promise<Attempt | null> {
      const r = await c.query(
        `update ${t('connect_attempts')} a set claimed_at = now()
         from ${t('connect_tokens')} k
         where k.id = a.connect_token_id and a.state_hash = $1 and a.browser_hash = $2
           and a.state = 'pending' and a.claimed_at is null and a.expires_at > now()
         returning a.id, a.tenant_id, a.integration, a.verifier_blob, k.owner, k.redirect_to, k.visibility`,
        [stateHash, browserHash],
      );
      return r.rows.length === 0 ? null : attempt.parse(r.rows[0]);
    },

    async finishAttempt(id: string, state: 'completed' | 'failed', accountId: string | null): Promise<void> {
      await c.query(`update ${t('connect_attempts')} set state = $2, account_id = $3, verifier_blob = null, finished_at = now() where id = $1`, [
        uuid.parse(id),
        state,
        accountId,
      ]);
    },

    // ---- accounts (P8.5 D2, D6). The sealed refresh token is written here; it is read only by the revoke and the worker.
    async findAccount(tenant: string, integration: string, owner: string, subjectId: string): Promise<string | null> {
      const r = await c.query(`select id from ${t('accounts')} where tenant_id = $1 and integration = $2 and owner = $3 and subject_id = $4`, [
        uuid.parse(tenant),
        integration,
        owner,
        subjectId,
      ]);
      return r.rows.length === 0 ? null : z.object({ id: z.string() }).parse(r.rows[0]).id;
    },

    // A consent for a subject this owner already has joins that account (P6.8 D3). `null` means the id changed under us: retry.
    async upsertAccount(
      tenant: string,
      v: {
        id: string;
        integration: string;
        owner: string;
        visibility: string;
        connected_by: string;
        subject_id: string;
        subject_label: string;
        scopes: string[];
        key_id: string;
        token_blob: Buffer;
      },
    ): Promise<{ id: string; created: boolean } | null> {
      const r = await c.query(
        `insert into ${t('accounts')} (id, tenant_id, integration, owner, visibility, connected_by, subject_id, subject_label, scopes, status, key_id, token_blob, version, connected_at, refreshed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11, 1, now(), now())
         on conflict (tenant_id, integration, owner, subject_id) do update set
           subject_label = excluded.subject_label, scopes = excluded.scopes, status = 'active', reason = null,
           connected_by = excluded.connected_by, key_id = excluded.key_id, token_blob = excluded.token_blob,
           version = accounts.version + 1, refreshed_at = now()
         where accounts.id = excluded.id
         returning id, (xmax = 0) as created`,
        [v.id, uuid.parse(tenant), v.integration, v.owner, v.visibility, v.connected_by, v.subject_id, v.subject_label, v.scopes, v.key_id, v.token_blob],
      );
      return r.rows.length === 0 ? null : z.object({ id: z.string(), created: z.boolean() }).parse(r.rows[0]);
    },

    // P8.7 D3: an account this owner may use: its own, or any the tenant shares. `owner` null is the whole tenant (an admin key).
    async getAccount(tenant: string, id: string, owner: string | null): Promise<AccountView | null> {
      const r = await c.query(
        `select ${ACCOUNT_COLUMNS} from ${t('accounts')}
         where tenant_id = $1 and id = $2 and ($3::text is null or owner = $3 or visibility = 'tenant')`,
        [uuid.parse(tenant), id, owner],
      );
      return r.rows.length === 0 ? null : accountView.parse(r.rows[0]);
    },

    async listAccounts(tenant: string, owner: string | null): Promise<AccountView[]> {
      const r = await c.query(
        `select ${ACCOUNT_COLUMNS} from ${t('accounts')}
         where tenant_id = $1 and ($2::text is null or owner = $2 or visibility = 'tenant') order by connected_at, id`,
        [uuid.parse(tenant), owner],
      );
      return z.array(accountView).parse(r.rows);
    },

    // P8.7 D5: a removed member leaves the tenant's shared accounts, which stay. Returns how many lost their connector.
    async unlinkConnector(tenant: string, owner: string): Promise<number> {
      const r = await c.query(`update ${t('accounts')} set connected_by = null where tenant_id = $1 and visibility = 'tenant' and connected_by = $2`, [
        uuid.parse(tenant),
        owner,
      ]);
      return r.rowCount ?? 0;
    },

    // P8.7 D5: a removed member's syncs stop, all of them, with the reason a deleted account gives. Returns how many stopped.
    async pauseOwnerSyncs(tenant: string, owner: string): Promise<number> {
      const r = await c.query(
        `update ${t('jobs')} set enabled = false, paused_reason = 'account_deleted', next_run_at = null, updated_at = now()
         where tenant_id = $1 and owner = $2 and enabled`,
        [uuid.parse(tenant), owner],
      );
      return r.rowCount ?? 0;
    },

    // The sealed refresh token and its key id, for the revoke only. Never returned by a route.
    async accountBlob(tenant: string, id: string): Promise<{ key_id: string; token_blob: Buffer } | null> {
      const r = await c.query(`select key_id, token_blob from ${t('accounts')} where tenant_id = $1 and id = $2`, [uuid.parse(tenant), id]);
      return r.rows.length === 0 ? null : z.object({ key_id: z.string(), token_blob: z.instanceof(Buffer) }).parse(r.rows[0]);
    },

    // P8.5 D6, in one statement, so it is all or nothing: the account's syncs stop with reason account_deleted, their source
    // connections let go of the account, the account is removed, the event is recorded, and the webhook (when the tenant has
    // one) is queued. Returns how many accounts were removed (0 or 1) and how many syncs stopped.
    async deleteAccount(
      tenant: string,
      id: string,
      v: { owner: string; integration: string; hook: { event: string; payload: Record<string, unknown> } },
    ): Promise<{ deleted: number; paused: number }> {
      const r = await c.query(
        `with paused as (
           update ${t('jobs')} set enabled = false, paused_reason = 'account_deleted', next_run_at = null, updated_at = now()
           where tenant_id = $1 and owner is not null
             and spec->'source'->>'connection' in (select name from ${t('connections')} where tenant_id = $1 and account_id = $2)
           returning name),
         unlinked as (
           update ${t('connections')} set account_id = null, updated_at = now() where tenant_id = $1 and account_id = $2 returning name),
         gone as (delete from ${t('accounts')} where tenant_id = $1 and id = $2 returning id, connected_by),
         logged as (
           insert into ${t('account_events')} (tenant_id, account_id, owner, integration, kind, connected_by)
           select $1::uuid, id, $3::text, $4::text, 'deleted', connected_by from gone returning id),
         queued as (
           insert into ${t('webhook_deliveries')} (tenant_id, event, payload)
           select $1::uuid, $5::text, $6::jsonb from gone
           where exists (select 1 from ${t('tenants')} where id = $1 and webhook_url is not null)
           returning id)
         select (select count(*) from gone)::int as deleted, (select count(*) from paused)::int as paused`,
        [uuid.parse(tenant), id, v.owner, v.integration, v.hook.event, JSON.stringify(v.hook.payload)],
      );
      return z.object({ deleted: z.coerce.number(), paused: z.coerce.number() }).parse(r.rows[0]);
    },

    // P8.5 D2, D6: an account's event, kept for the record (account_events, one row per change).
    async addAccountEvent(
      tenant: string,
      v: { account_id: string; owner: string; connected_by: string; integration: string; kind: 'connected' | 'reconnected' },
    ): Promise<void> {
      await c.query(`insert into ${t('account_events')} (tenant_id, account_id, owner, connected_by, integration, kind) values ($1, $2, $3, $4, $5, $6)`, [
        uuid.parse(tenant),
        v.account_id,
        v.owner,
        v.connected_by,
        v.integration,
        v.kind,
      ]);
    },

    // ---- P8.5 D3: a sync is a job with an owner, and its source is a connection that names the account. One statement.
    async createSync(
      tenant: string,
      v: {
        owner: string;
        name: string;
        source: { name: string; type: string; account: string; spec: Record<string, unknown> };
        job: { spec: Record<string, unknown>; spec_hash: string };
      },
    ): Promise<void> {
      await c.query(
        `with src as (
           insert into ${t('connections')} (tenant_id, name, role, type, spec, account_id)
           values ($1, $2, 'source', $3, $4::jsonb, $5) returning name)
         insert into ${t('jobs')} (tenant_id, name, owner, spec, spec_hash, next_run_at)
         select $1, $6, $7, $8::jsonb, $9, now() from src`,
        [
          uuid.parse(tenant),
          v.source.name,
          v.source.type,
          JSON.stringify(v.source.spec),
          v.source.account,
          v.name,
          v.owner,
          JSON.stringify(v.job.spec),
          v.job.spec_hash,
        ],
      );
    },

    async listSyncs(tenant: string, owner: string, limit: number): Promise<SyncRow[]> {
      const r = await c.query(
        `select ${SYNC_COLUMNS} ${SYNC_FROM(s)} where j.tenant_id = $1 and j.owner = $2 order by j.created_at desc, j.name limit $3`,
        [uuid.parse(tenant), owner, limit],
      );
      return z.array(syncRow).parse(r.rows);
    },

    async getSync(tenant: string, name: string): Promise<SyncRow | null> {
      const r = await c.query(`select ${SYNC_COLUMNS} ${SYNC_FROM(s)} where j.tenant_id = $1 and j.name = $2 and j.owner is not null`, [
        uuid.parse(tenant),
        identifier.parse(name),
      ]);
      return r.rows.length === 0 ? null : syncRow.parse(r.rows[0]);
    },

    // The sync and the source connection it alone uses, and its checkpoints. False when no sync of that name exists.
    async deleteSync(tenant: string, name: string): Promise<boolean> {
      const r = await c.query(
        `with gone as (delete from ${t('jobs')} where tenant_id = $1 and name = $2 and owner is not null returning name, spec),
         src as (delete from ${t('connections')} where tenant_id = $1 and name in (select spec->'source'->>'connection' from gone) returning name),
         cps as (delete from ${t('checkpoints')} where tenant_id = $1 and job_name in (select name from gone) returning job_name)
         select (select count(*) from gone)::int as n`,
        [uuid.parse(tenant), identifier.parse(name)],
      );
      return z.object({ n: z.coerce.number() }).parse(r.rows[0]).n > 0;
    },

    // ---- P8.5 D5: deliveries. A claim leases a row for a minute, so two senders do not send the same event.
    async claimDeliveries(limit: number): Promise<Delivery[]> {
      const r = await c.query(
        `with claimed as (
           update ${t('webhook_deliveries')} set next_attempt_at = now() + interval '1 minute'
           where id in (
             select id from ${t('webhook_deliveries')}
             where delivered_at is null and abandoned_at is null and next_attempt_at <= now()
             order by next_attempt_at limit $1 for update skip locked)
           returning id, tenant_id, event, payload, attempts, created_at)
         select c.id, c.tenant_id, c.event, c.payload, c.attempts, c.created_at, tn.webhook_url, tn.webhook_secret
         from claimed c join ${t('tenants')} tn on tn.id = c.tenant_id`,
        [limit],
      );
      return z.array(delivery).parse(r.rows);
    },

    async markDelivered(id: string): Promise<void> {
      await c.query(`update ${t('webhook_deliveries')} set delivered_at = now(), attempts = attempts + 1 where id = $1`, [uuid.parse(id)]);
    },

    async retryDelivery(id: string, next: Date): Promise<void> {
      await c.query(`update ${t('webhook_deliveries')} set attempts = attempts + 1, next_attempt_at = $2 where id = $1`, [uuid.parse(id), next]);
    },

    async abandonDelivery(id: string): Promise<void> {
      await c.query(`update ${t('webhook_deliveries')} set abandoned_at = now(), attempts = attempts + 1 where id = $1`, [uuid.parse(id)]);
    },
  };
}

export type ServiceStore = ReturnType<typeof serviceStore>;
