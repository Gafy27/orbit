import { z } from 'zod';
import { apiClient, staticCredential, type ClientOpts } from './api_client.ts';
import { accountCredential, type GrantDeps } from '../grant.ts';
import { accountRef } from '../providers.ts';
import type { SourceOpts } from '../source.ts';
import type { Credential } from '../auth.ts';
import type { Env, Job } from '../config.ts';
import { sourceCollection } from '../contract.ts';
import type { Table } from '../destination.ts';
import { apiError, keyOf, type Answer, type Connector, type Step } from '../connector.ts';
import { CONNECTORS } from '../connectors.ts';
import { OrbitError } from '../error.ts';
import { envName, name } from '../schema.ts';
import { flatten } from '../records.ts';
import { storedCursor } from '../state.ts';
import type { Batch, Json, Source } from '../source.ts';

// P4.1. One connector drives the loop; this file owns the checkpoint rules (D4, D7) and nothing API-specific.
// The stored cursor is { v: connector version, s: connector state }. A cursor with another version starts over (D4).
const cursorShape = z.object({ v: z.number().int(), s: z.json() });

// An HTTP API (P4.1). `connector` names a registry entry; its `settings` are checked against that connector's own
// schema here, so the config and the core never list a connector.
export const apiSettings = z
  .strictObject({
    type: z.literal('api'),
    connector: name,
    // The bearer token: a variable (`token_env`, the same `*_env` rule as every other secret, D3), or a stored grant
    // (`account`, `local:<integration>`), which renews its own token. Exactly one of them.
    token_env: envName.optional(),
    account: accountRef.optional(),
    settings: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((j, ctx) => {
    if ((j.token_env === undefined) === (j.account === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'set token_env or account, exactly one', path: ['account'] });
    }
    const impl = CONNECTORS[j.connector];
    if (!impl) {
      const known = Object.keys(CONNECTORS).join(', ') || 'none yet';
      ctx.addIssue({ code: 'custom', message: `unknown connector '${j.connector}' (known: ${known})`, path: ['connector'] });
      return;
    }
    const parsed = impl.settings.safeParse(j.settings);
    if (!parsed.success) ctx.addIssue({ code: 'custom', message: z.prettifyError(parsed.error), path: ['settings'] });
  });

export type ApiConfig = Extract<Job['source'], { type: 'api' }>;

export interface ApiSourceOpts extends ClientOpts {
  connector?: Connector; // a test seam; normally the registry entry named by the job's `connector`
  grant?: GrantDeps; // what a stored `account` needs: the vault, the integrations, the state dir (P6.6)
}

export type ApiSource = Source & { stats(): Record<string, number> };

// Two keys name the same columns, in any order.
const sameKey = (a: readonly string[], b: readonly string[]) => [...a].sort().join('\0') === [...b].sort().join('\0');

// The registry's entry: opened with its defaults. The source's own test seams (ApiSourceOpts) are not the shared ones.
export function apiOpen(job: Job, cfg: ApiConfig, env: Env, opts: SourceOpts): ApiSource {
  return apiSource(job, cfg, env, { grant: { ...opts, env }, fetch: opts.fetch });
}

// P9.1 D3. An API source reads the account its connector reads: the provider kinds come from the connector, not from the source.
// Typed by the one field they read: ApiConfig depends on the job types, which depend on this registry entry (a type cycle).
export const apiAccepts = (cfg: { connector: string }): readonly string[] => CONNECTORS[cfg.connector]?.accepts ?? [];
export const apiLabel = (cfg: { connector: string }): string => `the ${cfg.connector} source`;

export function apiSource(job: Job, cfg: ApiConfig, env: Env, opts: ApiSourceOpts = {}): ApiSource {
  const connector = opts.connector ?? CONNECTORS[cfg.connector];
  if (!connector) throw apiError('config', `job '${job.name}': unknown connector '${cfg.connector}'`);

  const settings = connector.settings.safeParse(cfg.settings);
  if (!settings.success) throw apiError('config', `job '${job.name}': ${z.prettifyError(settings.error)}`);

  let cred: Credential;
  if (cfg.account !== undefined) {
    if (opts.grant === undefined) throw apiError('config', `job '${job.name}': an account needs the grant store, which this caller did not pass`);
    cred = accountCredential(cfg.account, opts.grant);
  } else {
    const token = env[cfg.token_env ?? ''];
    if (!token) throw apiError('config', `job '${job.name}': environment variable ${cfg.token_env} is not set`);
    cred = staticCredential(token);
  }

  const client = apiClient(connector, cred, opts);
  const counters: Record<string, number> = {};
  const count = (name: string, n: number) => {
    if (n) counters[name] = (counters[name] ?? 0) + n;
  };

  // P4.2 D4, D2, D8: what /describe must say for this job's records to land. Each rule is one zod issue, so the
  // message names the rule that failed. `orbit check` and run start both read it.
  const mapped = [...Object.values(job.mapping ?? {}), ...(connector.columns?.(settings.data) ?? [])];
  const key = keyOf(connector, settings.data);
  const tableShape = z
    .looseObject({
      key: z.array(z.string()),
      columns: z.array(z.looseObject({ name: z.string() })),
    })
    .superRefine((d, ctx) => {
      if (!sameKey(d.key, key)) {
        ctx.addIssue({ code: 'custom', message: `the table key [${d.key.join(', ')}] is not the connector's key [${key.join(', ')}] (P4.2 D2)`, path: ['key'] });
      }
      const names = new Set(d.columns.map((c) => c.name));
      const absent = mapped.filter((c) => !names.has(c));
      if (absent.length) {
        ctx.addIssue({ code: 'custom', message: `mapped column(s) not in the table: ${absent.join(', ')} (P4.2 D8)`, path: ['columns'] });
      }
    });

  // A read answer must match the connector's shape. A mismatch is `bad_response`; the connector never guesses (D6).
  // P4.2 D3: a value with no flat form is left out here, and the summary counts it.
  const read = (state: Json | null, answer: Answer, page: Json | null): Step => {
    try {
      const step = connector.read(settings.data, state, answer, page);
      const records = step.records.map((r) => {
        const flat = flatten(r.row);
        count('values_left_out', flat.left_out);
        return { ...r, row: flat.row };
      });
      return { ...step, records };
    } catch (e) {
      if (e instanceof z.ZodError) throw apiError('bad_response', `job '${job.name}': the answer does not have the documented shape`);
      throw e;
    }
  };

  // The state to resume from. A different version means start over (D4); a corrupt state is a state error (P1.3).
  const resume = (after: Json | null): Json | null => {
    if (after === null) return null;
    const stored = storedCursor(cursorShape, job, after);
    return stored.v === connector.version ? storedCursor(connector.state, job, stored.s) : null;
  };

  return {
    // P7.2 D1: the connector is the one collection this source offers. Its cursor is the connector's own state, and its
    // key is the connector's key for these settings (P4.2 D2). Only upsert tables take it: the sink's sync modes say so (P7.2 D7).
    catalog: () => [
      sourceCollection.parse({
        name: cfg.connector,
        sync_modes: ['incremental'],
        source_defined_cursor: true,
        default_primary_key: keyOf(connector, settings.data),
      }),
    ],
    async *batches(after, { dryRun = false } = {}) {
      let state = resume(after);
      let page: Json | null = null; // P4.4 L2: the in-run position. It is never checkpointed, so a crash restarts the query
      for (;;) {
        const req = connector.request(settings.data, state, page);
        // D5: a dry run sends free requests only. A billable one stops it, so nothing is spent by a preview.
        if (dryRun && req.billable) {
          const spend = connector.estimate?.(settings.data); // P4.3 D5: what the run would cost, when the connector can say
          const cost = spend ? `; this run could spend up to ${JSON.stringify(spend)}` : '';
          throw apiError('billable_dry_run', `job '${job.name}': dry run stopped, the next request is billable (${req.method} ${new URL(req.url).pathname}) and was not sent${cost}`);
        }
        const step = read(state, await client.send(req), page);
        for (const [name, n] of Object.entries(step.counters ?? {})) count(name, n);
        const moved = JSON.stringify(step.state) !== JSON.stringify(state);

        // P4.3 D3, D5: a failed or expired job clears its handle before the run fails. The cleared state is
        // checkpointed first, so the next run starts a new job instead of failing on the same dead one.
        if (step.failure) {
          if (moved) yield { rows: [], refs: [], cursorAfter: { v: connector.version, s: step.state } };
          throw apiError(step.failure.class, `job '${job.name}': ${step.failure.message}`);
        }

        // D7: a batch with no rows is still a checkpoint when the state moved, such as a job id after a start.
        // A poll that changes nothing is not checkpointed, so polling does not write the state file. Refused records
        // (P4.4 D6) travel in the batch too, so the runner counts them where it counts every reject (P3.1 D3).
        const refused = step.rejected ?? [];
        if (step.records.length > 0 || moved || refused.length > 0) {
          const batch: Batch = {
            rows: step.records.map((r) => r.row),
            refs: step.records.map((r) => r.ref),
            cursorAfter: { v: connector.version, s: step.state },
            ...(refused.length > 0 && { rejected: refused }),
          };
          yield batch;
        }
        state = step.state;
        page = step.page ?? null;
        if (!step.more) return;
        if (step.wait_ms) await client.pause(step.wait_ms);
      }
    },

    // D5: `orbit check` sends the connector's free probe only, which proves the credential and the settings.
    async check() {
      const req = connector.probe(settings.data);
      if (req.billable) throw new OrbitError('internal', `job '${job.name}': the connector's probe request is billable`);
      const answer = await client.send(req);
      return connector.probeProblem?.(settings.data, answer) ?? null; // P4.4 D6: what the probe says about the settings
    },

    // P4.2 D2, D8: the table must be keyed by the connector's key and hold every mapped column.
    tableProblem(t: Table) {
      const parsed = tableShape.safeParse(t);
      return parsed.success ? null : z.prettifyError(parsed.error);
    },

    // The summary line's counters (P4.1 D6): requests and waits, then whatever the connector reports.
    stats: () => ({ requests: client.stats.requests, waited_ms: client.stats.waited_ms, ...counters }),

    // P4.3 D4: the connector's worst-case spend for these settings. `orbit check` prints it; no request is sent.
    estimate: () => connector.estimate?.(settings.data) ?? {},
  };
}
