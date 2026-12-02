import { createHash } from 'node:crypto';
import { z } from 'zod';
import { auth, authHeaderNames, credential } from '../auth.ts';
import { pack } from '../batch.ts';
import type { Env } from '../config.ts';
import type { DestinationDeclaration, DestinationSyncMode } from '../contract.ts';
import type { Destination, DestinationConnector, DestinationOpts, Plan, Sent, Table } from '../destination.ts';
import { OrbitError } from '../error.ts';
import { httpClient, retryPolicy, retryRules, type Refusal, type Step } from '../http.ts';
import type { Reject } from '../rejects.ts';
import { fillPlaceholders, headerName, isAuthHeader, originOf, placeholders, urlTemplate } from '../schema.ts';
import type { Item, Row } from '../source.ts';

// The generic HTTP sink (P7.4). A sibling of Cosmos and Rift, not a preset of either (D1): it posts records to any REST
// endpoint and names no product. Settings are one zod schema; the wire format is one table; the auth kinds live in
// auth.ts. The shared client (http.ts) does the exchange and the retry loop.

// ---- wire format (P7.6 D1, D3): one table; its keys are the only body modes there are -----------

interface Wire {
  per_request: number; // records one request may carry, before max_rows applies
  content_type: string; // the default; a static Content-Type header replaces it (P7.6 D1)
  encode(rows: Row[]): string;
}

const WIRE = {
  json_array: { per_request: Infinity, content_type: 'application/json', encode: (rows) => JSON.stringify(rows) },
  per_record: { per_request: 1, content_type: 'application/json', encode: ([row]) => JSON.stringify(row) },
  ndjson: {
    per_request: Infinity,
    content_type: 'application/x-ndjson',
    encode: (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
  },
} satisfies Record<string, Wire>;
type BodyMode = keyof typeof WIRE;

// ---- defaults (P7.4 D1, D3; P7.6 D3, D4): each number and name is written once, here -----------

const DEFAULTS = {
  max_rows: 1000, // P7.6 D3: the Cosmos numbers (P1.2 D3)
  max_bytes: 1024 * 1024, // one mebibyte
  success_status: [200, 201, 204], // P7.7 D1
  idempotency_header: 'Idempotency-Key', // P7.6 D4: draft-ietf-httpapi-idempotency-key-header-09
} as const;

// ---- settings (P7.4 D1, D3; P7.5 D1 to D4; P7.6 D1 to D4; P7.7 D1) ----------------------------

const bodyMode = z.enum(Object.keys(WIRE) as [BodyMode, ...BodyMode[]]);
// P7.4 D1, D3: the methods a write may use.
const writeMethod = z.enum(['POST', 'PUT', 'PATCH']);
// A value is printable ASCII: a line break would split the header, and the fetch refuses it.
const headerValue = z.string().regex(/^[\t\x20-\x7e]*$/, 'printable ASCII; no line breaks');
// Success is a whole-request status (P7.7 D1).
const successStatus = z.number().int().min(200).max(299);
// The health check has no record, so it has no placeholder to fill (P7.4 D3).
const healthUrl = urlTemplate.refine((u) => placeholders(u).length === 0, 'the health URL has no record to fill placeholders from');

// P7.6 D2. A field is one key of the flat body: its destination name, filled from a source field or from a constant.
// A field has a source field or a constant, not both.
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const field = z
  .strictObject({
    to: z.string().min(1), // the JSON name in the body, and the placeholder name in a URL or header
    from: z.string().min(1).optional(), // the source field, as the source yielded it
    constant: scalar.optional(), // a fixed value the record does not carry, such as a type name the API requires
    omit_if_empty: z.boolean().default(false), // a missing or empty value drops the name, rather than sending null or ''
  })
  .refine((f) => (f.from === undefined) !== (f.constant === undefined), 'a field needs a source field (from) or a constant, not both');
type Field = z.output<typeof field>;

// P7.6 D4. One header carries the replay identity. `false` turns it off: the replay risk is then the operator's.
const idempotency = z
  .union([z.literal(false), z.strictObject({ header: headerName.default(DEFAULTS.idempotency_header) })])
  .default({ header: DEFAULTS.idempotency_header });

export const httpSettings = z
  .strictObject({
    type: z.literal('http'),
    url: urlTemplate, // the request URL: the job's target, or the base a collection's path is joined to (P7.2 D4)
    method: writeMethod.default('POST'),
    body: bodyMode.default('json_array'),
    fields: z.array(field).min(1).optional(), // P7.6 D2: absent, each record is sent as it was read (P7.4 D5)
    headers: z.record(headerName, headerValue).default({}),
    auth: auth.default({ kind: 'none' }), // P7.5 D2: the credential, named by environment variable
    idempotency,
    max_rows: z.number().int().positive().default(DEFAULTS.max_rows),
    max_bytes: z.number().int().positive().default(DEFAULTS.max_bytes),
    success_status: z.array(successStatus).min(1).default([...DEFAULTS.success_status]),
    // P7.7 D2: the retry budget and the transient statuses, written as the shared schemas define them. Absent, the defaults.
    retry: z.strictObject({ ...retryPolicy.shape, ...retryRules.shape }).prefault({}),
    health: z.strictObject({ url: healthUrl, method: z.enum(['GET', 'HEAD']).default('GET') }).optional(),
  })
  .superRefine((s, ctx) => {
    const issue = (message: string, path: string[]) => ctx.addIssue({ code: 'custom', message, path });
    const repeated = (xs: string[]) => new Set(xs).size !== xs.length;
    const names = Object.keys(s.headers);
    const lower = names.map((n) => n.toLowerCase());
    const keyHeader = s.auth.kind === 'api_key' ? s.auth.header : undefined;
    const idemHeader = s.idempotency ? s.idempotency.header : undefined;
    const taken = (h: string | undefined) => h !== undefined && lower.includes(h.toLowerCase());

    if (names.some(isAuthHeader)) issue('Authorization is set by auth; leave it out', ['headers']);
    if (repeated(lower)) issue('a header name appears twice (names are case-insensitive)', ['headers']);
    if (taken(keyHeader)) issue('the api_key header is also a static header', ['auth', 'header']);
    if (taken(idemHeader)) issue('the idempotency header is also a static header', ['idempotency', 'header']);
    if (idemHeader !== undefined && isAuthHeader(idemHeader)) {
      issue('Authorization is set by auth, not the idempotency header', ['idempotency', 'header']);
    }
    if (Object.values(s.headers).some((v) => /[{}]/.test(fillPlaceholders(v, () => '')))) {
      issue('a placeholder is a field name in braces, such as {id}; other braces are not allowed', ['headers']);
    }

    const used = [s.url, ...Object.values(s.headers)].flatMap((t) => placeholders(t));
    if (used.length && s.body !== 'per_record') issue('placeholders need one request per record: set body to per_record', ['body']);
    if (s.fields) {
      const to = s.fields.map((f) => f.to);
      if (repeated(to)) issue('a destination name appears twice in fields', ['fields']);
      const unknown = used.find((p) => !to.includes(p));
      if (unknown !== undefined) issue(`{${unknown}} is not a destination name in fields`, ['fields']);
    }
    // The credential is sent to the health URL too, so it must be the same origin as the write (P7.5 D4).
    if (s.health && originOf(s.health.url) !== originOf(s.url)) {
      issue('the health URL must be on the same origin as url: the credential is sent to it', ['health', 'url']);
    }
  });
export type HttpSettings = z.output<typeof httpSettings>;

// P7.2 D7, P7.6 D4. Records, appended. append_dedup is offered while the idempotency header is on: a replay then carries
// the same key and is safe for an API that honours it.
const declarationFor = (s: HttpSettings): DestinationDeclaration => ({
  accepts: ['records'],
  sync_modes: s.idempotency ? ['append', 'append_dedup'] : ['append'],
});

// ---- the body a record becomes (P7.6 D2) and the placeholders it fills (P7.5 D1) ----------------

// A record or placeholder that cannot be sent as configured. Its request, or the record alone, is not sent (P7.5 D1).
class Unsendable extends Error {}

// P7.6 D2. The flat object a record becomes. Without fields, the record is sent as it was read.
function mapRow(fields: Field[] | undefined, row: Row): Row {
  if (fields === undefined) return row;
  const out: Row = {};
  for (const f of fields) {
    const value = f.from === undefined ? f.constant : row[f.from];
    const empty = value === undefined || value === null || value === '';
    if (empty && f.omit_if_empty) continue;
    if (!empty && !scalar.safeParse(value).success) throw new Unsendable(`${f.from} is not a string, number or boolean`);
    out[f.to] = value ?? null;
  }
  return out;
}

// `{field}` becomes the mapped record's value, `encode`d. A field that is absent, empty or not a scalar cannot be filled.
const fill = (template: string, row: Row, encode: (v: string) => string): string =>
  fillPlaceholders(template, (name) => {
    const v = row[name];
    if (v === '' || !scalar.safeParse(v).success) throw new Unsendable(`{${name}} is absent or empty`);
    return encode(String(v));
  });

// P7.6 D4. Derived from the job and the records' own keys, in order (their source_refs). The same records always give the
// same key. A new random value per attempt would make a retry look like a new request.
const idempotencyKey = (job: string, refs: string[]): string =>
  createHash('sha256').update(JSON.stringify([job, refs])).digest('hex');

// ---- addresses (P7.2 D4, P7.4 D1) ------------------------------------------

// A collection may name a path on the job's URL. It must stay on that origin, because the credential goes there.
function endpointFor(base: string, target: string | undefined, body: BodyMode): string {
  if (target === undefined) return base;
  const joined = `${base.replace(/\/+$/, '')}/${target.replace(/^\/+/, '')}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || originOf(joined) !== originOf(base)) {
    throw new OrbitError('config', `collection target '${target}' leaves ${originOf(base)}`);
  }
  if (placeholders(target).length > 0 && body !== 'per_record') {
    throw new OrbitError('config', `collection target '${target}' has placeholders, which need body: per_record`);
  }
  return joined;
}

// What a log line shows of a URL: the template without its query string (P4.1 D3). Placeholder names show; values never do.
const redact = (template: string): string => template.split(/[?#]/)[0] ?? template;

// ---- the requests a batch becomes ------------------------------------------

// One request as it will be sent: its items, the URL and headers with placeholders filled, and the exact body.
// The credential's headers are added at send time, so a dry run never asks for a token.
interface Wired {
  items: Item[];
  url: string;
  headers: Record<string, string>;
  body: string;
  bytes: number;
}

// The requests a batch becomes, in send order, and the rows that cannot be sent at all. Pure: a dry run and a send share
// it, so the preview is the request that would go out (P3.1 D2).
function wired(s: HttpSettings, endpoint: string, items: Item[], job: string): { requests: Wired[]; rejected: Reject[] } {
  const { per_request, content_type, encode } = WIRE[s.body];
  const rejected: Reject[] = [];
  // Mapping first, so the caps are measured on the body that is sent (P7.6 D3).
  const mapped: Item[] = [];
  for (const item of items) {
    try {
      mapped.push({ ...item, row: mapRow(s.fields, item.row) });
    } catch (e) {
      if (!(e instanceof Unsendable)) throw e;
      rejected.push({ source_ref: item.source_ref, reason: 'unmappable', hint: e.message });
    }
  }
  const packed = pack(mapped, Math.min(s.max_rows, per_request), s.max_bytes);
  rejected.push(...packed.rejected.map((i) => ({ source_ref: i.source_ref, reason: 'row_too_large' })));

  // A static Content-Type replaces the default (P7.6 D1).
  const explicitType = Object.keys(s.headers).some((n) => n.toLowerCase() === 'content-type');
  const requests: Wired[] = [];
  for (const batch of packed.requests) {
    // Placeholders exist only in per_record, where a batch is one record. Otherwise nothing is filled from the row.
    const row = batch[0]?.row ?? {};
    try {
      const headers = Object.fromEntries(
        Object.entries(s.headers).map(([name, value]) => {
          const out = fill(value, row, (v) => v);
          if (!headerValue.safeParse(out).success) throw new Unsendable(`${name} is not printable ASCII once filled`);
          return [name, out];
        }),
      );
      const body = encode(batch.map((i) => i.row));
      requests.push({
        items: batch,
        url: fill(endpoint, row, encodeURIComponent),
        headers: {
          ...(explicitType ? {} : { 'Content-Type': content_type }),
          ...headers,
          ...(s.idempotency && { [s.idempotency.header]: idempotencyKey(job, batch.map((i) => i.source_ref)) }),
        },
        body,
        bytes: Buffer.byteLength(body),
      });
    } catch (e) {
      if (!(e instanceof Unsendable)) throw e;
      rejected.push(...batch.map((i) => ({ source_ref: i.source_ref, reason: 'missing_placeholder', hint: e.message })));
    }
  }
  return { requests, rejected };
}

// ---- the connector ----------------------------------------------------------

export function openHttp(s: HttpSettings, env: Env, opts: DestinationOpts = {}): Destination {
  const endpoint = endpointFor(s.url, opts.collection_target, s.body);
  const label = redact(endpoint);
  const job = opts.job ?? '';
  const declaration = declarationFor(s);
  // The settings' retry budget and transient statuses; a test's seam overrides the budget (P7.7 D2).
  const http = httpClient({ label, fetch: opts.fetch, retry: { ...s.retry, ...opts.retry }, rules: s.retry, onRetry: opts.onRetry });
  const cred = credential(s.auth, env, http);

  // The core resolves the job's catalog against the declaration first (P7.2 D5), so only a declared mode reaches here.
  const declared = (mode: DestinationSyncMode): void => {
    if (!declaration.sync_modes.includes(mode)) throw new OrbitError('internal', `the http destination cannot run ${mode}`);
  };

  // P7.4 D3. Check and the dry run ask for the credential (an OAuth token is proved by its request), then GET the health URL
  // with it. A redirect is not a 2xx, so it fails the check (P7.5 D1).
  async function probe(): Promise<void> {
    const headers = await cred.headers();
    if (!s.health) return;
    const r = await http.exchange(s.health.url, { method: s.health.method, headers, redirect: 'manual' });
    if (!r.ok) {
      throw new OrbitError('destination', `${label}: health check ${s.health.method} ${redact(s.health.url)} -> ${r.error ?? r.status}`, {
        details: { status: r.status },
      });
    }
  }

  // The outcome of one request. A refused request is final and is that request's rejects (P7.7 D3). A 401 on an OAuth
  // credential renews the token once for this write (P6.6 D5, P7.7 D2). A redirect is a refusal, never followed (P7.5 D1).
  // A 2xx outside success_status is not an acknowledgement: the API accepted the work but did not finish it (P7.7 D1).
  type Outcome = { acked: true } | Refusal;
  const write = (req: Wired): Promise<Outcome> => {
    let renewed = false;
    return http.retrying<Outcome>('write', async (): Promise<Step<Outcome>> => {
      const sent = { ...req.headers, ...(await cred.headers()) };
      const r = await http.exchange(req.url, { method: s.method, headers: sent, body: req.body, redirect: 'manual' });
      if (s.success_status.includes(r.status)) return { done: true, value: { acked: true } };
      if (r.ok) {
        const refusal: Refusal = {
          refused: true,
          status: r.status,
          code: 'not_success',
          hint: `success_status is ${s.success_status.join(', ')}`,
          message: `${r.status} is not a success status`,
        };
        return { done: true, value: refusal };
      }
      if (r.status === 401 && !renewed) {
        renewed = true;
        if (await cred.recover(sent)) return { done: false, why: '401: token renewed', waitMs: 0 };
      }
      const bad = http.classify(r);
      if (bad === undefined) throw new OrbitError('internal', `${label}: a failed reply was not classified`);
      return 'refused' in bad ? { done: true, value: bad } : bad;
    });
  };

  return {
    note: 'HTTP: the preview shows each request, its method and its size. The endpoint may still refuse it; no response body is read.',

    // The one request a run makes here is the health check, when one is configured (P7.4 D5). The table is read from settings.
    async describe(): Promise<Table> {
      await probe();
      return { key: [], declaration, max_batch: { rows: s.max_rows, bytes: s.max_bytes } };
    },

    // What `orbit check` prints for this target. Called after describe, which fails when the health check does.
    summary: () => ({
      url: label,
      method: s.method,
      body: s.body,
      auth: s.auth.kind,
      idempotency: s.idempotency ? s.idempotency.header : 'off',
      health: s.health ? 'ok' : 'not_configured',
    }),

    plan(_table, items, mode): Plan {
      declared(mode);
      const w = wired(s, endpoint, items as Item[], job);
      return {
        requests: w.requests.map((r) => r.items),
        rejected: w.rejected,
        details: w.requests.map((r) => ({
          method: s.method,
          url: label, // the template: placeholder names, never the values
          headers: [...Object.keys(r.headers), ...authHeaderNames(s.auth)], // names only, never a value
          body: s.body,
          bytes: r.bytes,
        })),
      };
    },

    async send(_table, items, opts): Promise<Sent> {
      declared(opts.sync_mode);
      const w = wired(s, endpoint, items as Item[], job);
      const sent: Sent = { sent: 0, key_exists: 0, rejected: [...w.rejected] };
      // P3.1 D3. Once this batch would take the run past max_rejects_per_run, the run fails; so no later request is sent
      // past the point of failure. A stop policy (no room) sends nothing after the first refusal.
      let room = (opts.reject_room ?? Infinity) - w.rejected.length;
      for (const req of w.requests) {
        if (room < 0) break;
        const out = await write(req);
        if ('acked' in out) sent.sent += req.items.length;
        else {
          const reject = { reason: 'refused', code: out.code ?? String(out.status), hint: out.hint };
          sent.rejected.push(...req.items.map((i) => ({ source_ref: i.source_ref, ...reject })));
          room -= req.items.length;
        }
      }
      return sent;
    },
  };
}

export const httpDestination: DestinationConnector<typeof httpSettings> = {
  settings: httpSettings,
  open: openHttp,
};
