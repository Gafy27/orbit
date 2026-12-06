import { z } from 'zod';

// P8.1 D1, D6: the service tables, as migration steps after the vault's (vault_pg.ts). One schema, one version and one
// migrate command cover both. Steps are additive, with one exception: the vault's unique key on accounts becomes per tenant.
//
// Every allowed value is declared once here, as a zod list, and the CHECK constraints are written from the same lists. The
// database and the TypeScript code cannot disagree about what a status or a scope may be.

export type Step = { version: number; sql: (s: string) => string };

// The P1.1 identifier rule: a name becomes a file name, a URL segment and a log field, so it is a plain slug.
export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const identifier = z.string().regex(IDENTIFIER, 'letters, digits, "." "_" and "-" only, starting with a letter or digit');

export const ROLES = ['source', 'destination'] as const;
export const ACCOUNT_VISIBILITY = ['member', 'tenant'] as const; // P8.7 D2: private to its member, or shared with the tenant
// P8.7 D2: the owner an account shared with the tenant holds. A member id can never be this, so the two never collide.
export const TENANT_OWNER = 'tenant';
export const API_KEY_SCOPES = ['admin', 'connect'] as const; // P8.2 D2
export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'abandoned'] as const; // P8.6
export const RUN_FINAL = ['succeeded', 'failed', 'abandoned'] as const;
export const CONNECT_ATTEMPT_STATES = ['pending', 'completed', 'failed'] as const; // P8.5 D2
export const WEBHOOK_EVENTS = ['account.dead', 'account.deleted', 'sync.completed', 'sync.failed'] as const; // P8.5 D5
export const PAUSE_REASONS = ['account_deleted'] as const; // P8.5 D6: why a sync stopped without being deleted

// P8.1 D1: the operator is one tenant. The vault's existing rows belong to it when the schema gains tenants.
export const OPERATOR_TENANT = 'operator';

// `'a', 'b'` for a CHECK. The lists are constants in this file, never user input.
const oneOf = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
const nameCheck = (column: string) => `check (${column} ~ '${IDENTIFIER.source}')`;
const tenantRef = (s: string) => `tenant_id uuid not null references ${s}.tenants (id) on delete cascade`;

// Each vault table gets its tenant. The one existing row set moves to the operator tenant; any table filled later must name one.
const addTenant = (s: string, table: string) => `
  alter table ${s}.${table} add column tenant_id uuid references ${s}.tenants (id);
  update ${s}.${table} set tenant_id = (select id from ${s}.tenants where name = '${OPERATOR_TENANT}');
  alter table ${s}.${table} alter column tenant_id set not null;
`;

export const SERVICE_STEPS: Step[] = [
  {
    version: 3,
    sql: (s) => `
      create table ${s}.tenants (
        id uuid primary key default gen_random_uuid(),
        name text not null unique check (name ~ '${IDENTIFIER.source}'),
        allowed_redirects text[] not null default '{}',
        webhook_url text,
        webhook_secret text,
        created_at timestamptz not null default now()
      );
      insert into ${s}.tenants (name) values ('${OPERATOR_TENANT}');

      ${["accounts", "account_events", "leases"].map((t) => addTenant(s, t)).join('')}

      alter table ${s}.accounts drop constraint accounts_integration_owner_subject_id_key;
      alter table ${s}.accounts add constraint accounts_tenant_integration_owner_subject_key unique (tenant_id, integration, owner, subject_id);

      create table ${s}.api_keys (
        id uuid primary key default gen_random_uuid(),
        ${tenantRef(s)},
        name text not null ${nameCheck('name')},
        prefix text not null unique,
        hash text not null,
        scopes text[] not null check (cardinality(scopes) > 0 and scopes <@ array[${oneOf(API_KEY_SCOPES)}]::text[]),
        last_used_at timestamptz,
        revoked_at timestamptz,
        created_at timestamptz not null default now()
      );

      create table ${s}.secrets (
        ${tenantRef(s)},
        name text not null ${nameCheck('name')},
        key_id text not null check (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
        blob bytea not null check (octet_length(blob) > 28),
        updated_at timestamptz not null default now(),
        primary key (tenant_id, name)
      );

      create table ${s}.connections (
        ${tenantRef(s)},
        name text not null ${nameCheck('name')},
        role text not null check (role in (${oneOf(ROLES)})),
        type text not null check (length(type) > 0),
        spec jsonb not null,
        account_id text references ${s}.accounts (id),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        primary key (tenant_id, name)
      );

      create table ${s}.integrations (
        ${tenantRef(s)},
        name text not null ${nameCheck('name')},
        provider text not null,
        mode text not null check (mode in ('native')), -- P8.7 withdrew the broker: step 6 drops this column
        client_id text not null,
        client_secret text not null,
        scopes text[] not null default '{}',
        redirect_uris text[] not null default '{}',
        created_at timestamptz not null default now(),
        primary key (tenant_id, name)
      );

      create table ${s}.jobs (
        ${tenantRef(s)},
        name text not null ${nameCheck('name')},
        owner text check (owner is null or length(owner) between 1 and 512),
        spec jsonb not null,
        spec_hash text not null check (spec_hash ~ '^[0-9a-f]{64}$'),
        enabled boolean not null default true,
        next_run_at timestamptz,
        failure_count integer not null default 0 check (failure_count >= 0),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        primary key (tenant_id, name)
      );
      create index jobs_due on ${s}.jobs (next_run_at) where enabled;

      create table ${s}.checkpoints (
        ${tenantRef(s)},
        job_name text not null,
        collection text not null default '',
        cursor jsonb not null,
        updated_at timestamptz not null default now(),
        primary key (tenant_id, job_name, collection)
      );

      create table ${s}.runs (
        id uuid primary key default gen_random_uuid(),
        ${tenantRef(s)},
        job_name text not null,
        status text not null check (status in (${oneOf(RUN_STATUSES)})),
        exit_code integer check (exit_code between 0 and 3),
        failure_class text,
        summary jsonb,
        started_at timestamptz,
        finished_at timestamptz
      );
      create index runs_by_job on ${s}.runs (tenant_id, job_name, started_at desc);

      create table ${s}.run_events (
        seq bigint generated always as identity primary key,
        run_id uuid not null references ${s}.runs (id) on delete cascade,
        ${tenantRef(s)},
        event jsonb not null,
        at timestamptz not null default now()
      );
      create index run_events_by_run on ${s}.run_events (run_id, seq);

      create table ${s}.connect_tokens (
        id uuid primary key default gen_random_uuid(),
        ${tenantRef(s)},
        token_hash text not null unique,
        owner text not null check (length(owner) between 1 and 512),
        integration text not null ${nameCheck('integration')},
        redirect_to text not null,
        expires_at timestamptz not null,
        used_at timestamptz,
        created_at timestamptz not null default now()
      );

      create table ${s}.connect_attempts (
        id uuid primary key default gen_random_uuid(),
        ${tenantRef(s)},
        connect_token_id uuid references ${s}.connect_tokens (id) on delete set null,
        integration text not null,
        state text not null check (state in (${oneOf(CONNECT_ATTEMPT_STATES)})),
        account_id text references ${s}.accounts (id) on delete set null,
        created_at timestamptz not null default now(),
        finished_at timestamptz
      );

      create table ${s}.webhook_deliveries (
        id uuid primary key default gen_random_uuid(),
        ${tenantRef(s)},
        event text not null check (event in (${oneOf(WEBHOOK_EVENTS)})),
        payload jsonb not null,
        attempts integer not null default 0 check (attempts >= 0),
        next_attempt_at timestamptz not null default now(),
        delivered_at timestamptz,
        created_at timestamptz not null default now()
      );
      create index webhook_deliveries_due on ${s}.webhook_deliveries (next_attempt_at) where delivered_at is null;
    `,
  },
  {
    // P8.5 D2: an attempt is found by its state and proved by its browser cookie; the PKCE verifier is sealed while it waits.
    // D6: a sync that was paused by a deletion says why. D5: a delivery given up after 24 hours is kept, marked, not deleted.
    version: 4,
    sql: (s) => `
      alter table ${s}.connect_attempts
        add column state_hash text unique,
        add column browser_hash text,
        add column verifier_blob bytea,
        add column expires_at timestamptz,
        add column claimed_at timestamptz;
      alter table ${s}.jobs add column paused_reason text check (paused_reason in (${oneOf(PAUSE_REASONS)}));
      alter table ${s}.webhook_deliveries add column abandoned_at timestamptz;
    `,
  },
  {
    // P8.6 D1, D2: a job is leased while one worker runs it. A run records the time it was due and when it was requested.
    version: 5,
    sql: (s) => `
      alter table ${s}.jobs add column lease_holder text, add column lease_expires_at timestamptz;
      alter table ${s}.runs add column scheduled_for timestamptz, add column created_at timestamptz not null default now();
      create index runs_queued on ${s}.runs (tenant_id, job_name, created_at) where status = 'queued';
    `,
  },
  {
    // P8.7 D2, D4: an account is private to its member or shared with the tenant, and records the member who connected it.
    // The shared owner is the only owner that is shared, and no other owner can be. An integration loses its broker mode
    // (withdrawn) and says whether its accounts may be shared. A connect token carries the visibility the host chose.
    version: 6,
    sql: (s) => `
      alter table ${s}.accounts
        add column visibility text not null default 'member' check (visibility in (${oneOf(ACCOUNT_VISIBILITY)})),
        add column connected_by text check (length(connected_by) between 1 and 512),
        add constraint accounts_visibility_owner check ((visibility = 'tenant') = (owner = '${TENANT_OWNER}'));
      update ${s}.accounts set connected_by = owner;
      alter table ${s}.connect_tokens add column visibility text not null default 'member' check (visibility in (${oneOf(ACCOUNT_VISIBILITY)}));
      alter table ${s}.account_events add column connected_by text;
      alter table ${s}.integrations drop column mode, add column allow_tenant_shared boolean not null default false;
    `,
  },
];
