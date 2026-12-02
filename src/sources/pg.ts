import { Client, types } from 'pg';
import { z } from 'zod';
import type { Env, Job, PostgresConfig } from '../config.ts';
import { sourceCollection } from '../contract.ts';
import { OrbitError } from '../error.ts';
import { envName, name, names } from '../schema.ts';
import { storedCursor } from '../state.ts';
import type { Json, Row, Source } from '../source.ts';

// P2.1. Keyset pages over `(watermark, key)`; the cursor holds the database's own text, never a JS Date.

export const postgresSettings = z.strictObject({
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

// P2.3 D2: these types reach the mapper as the database's own text: no Date (drops microseconds), no float (drops digits).
// Everything else is pg's default; bytea becomes base64. Known gap: array OIDs are not exported by pg-types, so arrays of
// these types (timestamp[], numeric[] ...) still get pg's default parse.
const AS_TEXT = new Set([types.builtins.DATE, types.builtins.TIMESTAMP, types.builtins.TIMESTAMPTZ, types.builtins.NUMERIC, types.builtins.INT8]);
const pgTypes = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (AS_TEXT.has(oid)) return (text: string) => text;
    if (oid === types.builtins.BYTEA) {
      const parse = types.getTypeParser(oid, format);
      return (text: string) => (parse(text) as Buffer).toString('base64');
    }
    return types.getTypeParser(oid, format);
  },
};

// The watermark types the keyset compares exactly, named as format_type() prints them without a typmod.
const watermarkType = z.enum(['timestamp with time zone', 'timestamp without time zone', 'bigint']);
const catalogRow = z.object({ name: z.string(), type: z.string() });
const cutoffRow = z.object({ c: z.string().nullable() });
const existsRow = z.object({ has_null: z.boolean() });

type Col = { name: string; type: string };
type Cursor = { w?: string; k: string[] };

// Identifiers come from the config, so they are quoted here. Values are always bind parameters.
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const qualified = (name: string) => name.split('.').map(ident).join('.');

const dsnFrom = (name: string, env: Env): string => {
  const dsn = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(env[name]);
  if (!dsn.success) throw new OrbitError('config', `${name} must be a postgres:// URL`);
  return dsn.data;
};

// A driver error becomes a source failure. The DSN and its password never reach a log line; the SQLSTATE code does.
function failure(e: unknown, dsn: string): OrbitError {
  if (e instanceof OrbitError) return e;
  const { password } = new URL(dsn);
  let message = e instanceof Error ? e.message : String(e);
  for (const secret of [dsn, password, decodeURIComponent(password)].filter(Boolean)) {
    message = message.replaceAll(secret, '***');
  }
  return new OrbitError('source', message, { cause: e, details: { code: (e as { code?: string } | undefined)?.code } });
}

// One page: rows after `after` (if any), up to the cutoff, in watermark-then-key order.
function pageQuery(plan: Plan, after: string[] | undefined, limit: number): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const bind = (value: unknown, type: string) => {
    values.push(value);
    return `$${values.length}::${type}`;
  };
  const order = [...(plan.w ? [plan.w] : []), ...plan.keys];
  const conds: string[] = [];
  if (after) {
    const tuple = order.map((c) => ident(c.name)).join(', ');
    const params = order.map((c, i) => bind(after[i], c.type)).join(', ');
    conds.push(`(${tuple}) > (${params})`);
  }
  if (plan.w) conds.push(`${ident(plan.w.name)} <= ${bind(plan.cutoff, plan.w.type)}`);

  // Lag is computed by the database against the same now(); bigint watermarks have no time to lag behind (P3.1 D1).
  const selected = [
    plan.select,
    ...(plan.w ? [`${ident(plan.w.name)}::text AS __orbit_w`] : []),
    `ARRAY[${plan.keys.map((k) => `${ident(k.name)}::text`).join(', ')}] AS __orbit_k`,
    ...(plan.w && plan.w.type !== 'bigint' ? [`EXTRACT(EPOCH FROM now() - ${ident(plan.w.name)})::float8 AS __orbit_lag`] : []),
  ];
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const text = `SELECT ${selected.join(', ')} FROM ${plan.from} ${where} ORDER BY ${order.map((c) => ident(c.name)).join(', ')} LIMIT ${bind(limit, 'bigint')}`;
  return { text, values };
}

interface Plan {
  from: string;
  select: string;
  w: Col | undefined;
  keys: Col[];
  cutoff: string | null;
}

const strip = ({ __orbit_w, __orbit_k, __orbit_lag, ...row }: Row): Row => row;
const toJson = (c: Cursor): Json => (c.w === undefined ? { k: c.k } : { w: c.w, k: c.k });

export function postgresSource(job: Job, cfg: PostgresConfig, env: Env): Source {
  const dsn = dsnFrom(cfg.dsn_env, env);
  const incremental = cfg.watermark !== undefined;
  const from = qualified(cfg.table);
  const select = cfg.columns?.map(ident).join(', ') ?? '*';
  const cursorShape = z.object({
    w: incremental ? z.string() : z.undefined(),
    k: z.array(z.string()).length(cfg.key.length),
  });

  const open = async (): Promise<Client> => {
    const client = new Client({
      connectionString: dsn,
      application_name: `orbit/${job.name}`,
      statement_timeout: cfg.statement_timeout_ms,
      types: pgTypes,
    });
    try {
      await client.connect();
    } catch (e) {
      throw failure(e, dsn);
    }
    return client;
  };

  // Types come from the catalog, so the casts in the page query match the columns exactly.
  async function columnsOf(client: Client): Promise<{ w: Col | undefined; keys: Col[] }> {
    const names = [...(cfg.watermark ? [cfg.watermark] : []), ...cfg.key];
    const { rows } = await client.query(
      `SELECT attname::text AS name, format_type(atttypid, NULL) AS type
         FROM pg_attribute
        WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped AND attname::text = ANY($2::text[])`,
      [from, names],
    );
    const found = new Map(z.array(catalogRow).parse(rows).map((c) => [c.name, c.type]));
    const lookup = (name: string): Col => {
      const type = found.get(name);
      if (type === undefined) throw new OrbitError('source', `${cfg.table} has no column '${name}' (or no such table or view)`);
      return { name, type };
    };
    const w = cfg.watermark ? lookup(cfg.watermark) : undefined;
    if (w && !watermarkType.safeParse(w.type).success) {
      throw new OrbitError('source', `watermark '${w.name}' is ${w.type}; use timestamp, timestamptz or bigint`);
    }
    return { w, keys: cfg.key.map(lookup) };
  }

  // Read once at run start, so the run ends even when the table never stops changing (P2.1 D1).
  // Timestamps: now() minus the lag, computed by the database. bigint: the current maximum, no lag.
  async function cutoffOf(client: Client, w: Col): Promise<string | null> {
    if (w.type === 'bigint') {
      const { rows } = await client.query(`SELECT max(${ident(w.name)})::text AS c FROM ${from}`);
      return cutoffRow.parse(rows[0]).c;
    }
    const { rows } = await client.query(`SELECT (now() - make_interval(secs => $1))::${w.type}::text AS c`, [cfg.lag_seconds]);
    return cutoffRow.parse(rows[0]).c;
  }

  // A stored cursor is only meaningful for the same key and watermark; anything else is a state error.
  const resume = (after: Json | null): Cursor | undefined =>
    incremental && after !== null ? storedCursor(cursorShape, job, after) : undefined;

  return {
    // P7.2 D1: the configured table is the one collection. A watermark makes it incremental (P2.1 D2); none means full.
    catalog: () => [
      sourceCollection.parse({
        name: cfg.table,
        sync_modes: [incremental ? 'incremental' : 'full_refresh'],
        default_cursor_field: cfg.watermark,
        default_primary_key: cfg.key,
      }),
    ],
    async *batches(after) {
      const client = await open();
      try {
        const cols = await columnsOf(client);
        const plan: Plan = { from, select, ...cols, cutoff: cols.w ? await cutoffOf(client, cols.w) : null };
        // Full mode re-reads the whole table every run, so a stored cursor is ignored.
        let cursor = resume(after);
        for (;;) {
          const flat = cursor && [...(cursor.w !== undefined ? [cursor.w] : []), ...cursor.k];
          const { text, values } = pageQuery(plan, flat, job.batch_size);
          const { rows } = await client.query(text, values);
          const last = rows.at(-1);
          if (!last) return;
          const next = cursorShape.parse({ w: last.__orbit_w, k: last.__orbit_k });
          yield {
            rows: rows.map(strip),
            refs: rows.map((r) => JSON.stringify(r.__orbit_k)), // the key tuple: identifies the row, never its body
            cursorAfter: toJson(next),
            ...(typeof last.__orbit_lag === 'number' && { lag_seconds: last.__orbit_lag }),
          };
          if (rows.length < job.batch_size) return;
          cursor = next;
        }
      } catch (e) {
        throw failure(e, dsn);
      } finally {
        await client.end().catch(() => undefined);
      }
    },

    async check() {
      const client = await open();
      try {
        const { w } = await columnsOf(client);
        if (!w) return null;
        const { rows } = await client.query(`SELECT EXISTS (SELECT 1 FROM ${from} WHERE ${ident(w.name)} IS NULL) AS has_null`);
        return existsRow.parse(rows[0]).has_null
          ? `watermark '${w.name}' has NULL values; rows with a NULL watermark are never read`
          : null;
      } catch (e) {
        throw failure(e, dsn);
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
}
