import { z } from 'zod';
import { apiError, type Connector, type Request, type Step } from '../../connector.ts';
import type { Reject } from '../../rejects.ts';
import type { Row } from '../../source.ts';

// P4.4. One Notion data source, copied into one table. Each page is a row keyed by `page_id` (D7). A run reads the data
// source's schema first (D6), then queries the pages edited since the saved watermark, oldest first (D3). Notion's own
// cursors are followed inside one run and never saved (L2). Property values are flattened here (D6). Only properties
// are copied: the page body is not read (Q3 is open, so D4's body option is not built).

const API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2026-12-01'; // D2: pinned. Moving it changes row shapes, so it is a design change
// P9.1 D4. Notion's product facts, read from this one schema; the defaults are the values the design fixes.
const limits = z
  .strictObject({
    page_size: z.number().int().positive().default(100), // D2: the most a query page holds
    pace_ms: z.number().int().nonnegative().default(350), // D5: about three requests a second, the data source query limit
  })
  .parse({});
const KEY: [string, ...string[]] = ['page_id']; // D7
const ORBIT_COLUMNS = ['page_id', 'last_edited_time']; // D7: written by Orbit, so a property may not map onto them

// D6: the property types whose values Orbit copies. Anything else, including people, files, rollup, verification,
// button, place, created_by and last_edited_by, is a config error.
const SUPPORTED: ReadonlySet<string> = new Set([
  'title', 'rich_text', 'number', 'select', 'status', 'multi_select', 'date', 'checkbox',
  'url', 'email', 'phone_number', 'relation', 'formula', 'created_time', 'last_edited_time', 'unique_id',
]);

// D6: refused answers. The connection cannot read the data source (403), or the data source is not shared with the
// connection (404). Both are `forbidden` (P4.1 D6), and the message says what to change in Notion.
const REFUSED: Record<number, string> = {
  403: 'Notion refused the data source (403 restricted_resource); the connection may lack the read content capability',
  404: 'Notion cannot find the data source (404); share the data source with the connection in Notion',
};

// ---- settings (D1) ----------------------------------------------------------------------------

const dataSourceId = z
  .string()
  .regex(/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i, 'a Notion data source id (a UUID)');

export const settings = z.strictObject({
  data_source_id: dataSourceId,
  // D1: Notion property name to Cosmos column. Only these properties are requested (D2) and copied (D6).
  properties: z
    .record(z.string().min(1), z.string().min(1))
    .refine((p) => Object.keys(p).length > 0, 'list at least one property')
    .refine((p) => new Set(Object.values(p)).size === Object.keys(p).length, 'two properties map to one column')
    .refine((p) => !Object.values(p).some((c) => ORBIT_COLUMNS.includes(c)), 'page_id and last_edited_time are written by Orbit'),
});
export type Settings = z.output<typeof settings>;

// ---- answers (only the fields Orbit reads; zod drops the rest) --------------------------------

const dataSource = z.looseObject({
  properties: z.record(z.string(), z.looseObject({ id: z.string().min(1), type: z.string().min(1) })),
});

const plain = z.looseObject({ plain_text: z.string() });
const named = z.looseObject({ name: z.string() });
const joined = (parts: { plain_text: string }[]) => parts.map((p) => p.plain_text).join('');

const queryPage = z.looseObject({
  id: z.string().min(1),
  last_edited_time: z.iso.datetime({ offset: true }),
  properties: z.record(z.string(), z.unknown()),
});

const queryAnswer = z.looseObject({
  results: z.array(queryPage),
  has_more: z.boolean(),
  next_cursor: z.string().min(1).nullable(),
  // D3: at Notion's result cap the query reports `incomplete` with this reason.
  request_status: z.looseObject({ type: z.string(), reason: z.string().nullish() }).nullish(),
});

const rateLimit = z.looseObject({ additional_data: z.looseObject({ rate_limit_reason: z.string().optional() }).optional() });

// ---- cursor and in-run position (D3, L2) -------------------------------------------------------

// D3: the watermark is the last_edited_time of the last page in the last acknowledged batch. null: nothing acknowledged.
const cursor = z.strictObject({ watermark: z.iso.datetime({ offset: true }) }).nullable();

// The in-run position. Never saved (L2): a crash starts a new query from the watermark. `to` is the host time at the
// run's start (D3). `from` is the watermark the current query began with, which its filter must keep. `cursor` is
// Notion's start_cursor for the next page of that query. `ids` are the mapped properties' ids (D2).
const position = z
  .strictObject({
    to: z.iso.datetime({ offset: true }),
    from: z.iso.datetime({ offset: true }).nullable(),
    cursor: z.string().min(1).nullable(),
    ids: z.array(z.string().min(1)).min(1),
  })
  .nullable();
type Position = NonNullable<z.output<typeof position>>;

// ---- helpers -----------------------------------------------------------------------------------

const dataSourceUrl = (s: Settings) => `${API}/data_sources/${encodeURIComponent(s.data_source_id)}`;

// D5: the schema and the query only read, so both are free and safe to repeat.
const schemaRequest = (s: Settings): Request => ({
  method: 'GET',
  url: dataSourceUrl(s),
  billable: false,
  repeatable: true,
  answers: [403, 404], // read by `read` and `probeProblem`, which name the refusal (D6)
});

// D3: the window of one query. The lower bound is inclusive, so a boundary minute is read again and upserted. The
// upper bound is the run's start, which bounds a run on a data source that is edited all the time.
const windowOf = (pos: Position) => {
  const lower = pos.from === null ? [] : [{ timestamp: 'last_edited_time', last_edited_time: { on_or_after: pos.from } }];
  const upper = { timestamp: 'last_edited_time', last_edited_time: { on_or_before: pos.to } };
  return lower.length ? { and: [...lower, upper] } : upper;
};

// D6: checks the listed properties against the data source. Returns their ids, or the first problem.
function resolve(s: Settings, ds: z.output<typeof dataSource>): { ids: string[] } | { problem: string } {
  const ids: string[] = [];
  for (const prop of Object.keys(s.properties)) {
    const def = Object.hasOwn(ds.properties, prop) ? ds.properties[prop] : undefined;
    if (def === undefined) return { problem: `property '${prop}' is not in the data source (P4.4 D6)` };
    if (!SUPPORTED.has(def.type)) return { problem: `property '${prop}' has type '${def.type}', which Orbit does not copy (P4.4 D6)` };
    ids.push(def.id);
  }
  return { ids };
}

// D6: one property's value as a flat value (P4.2 D3). A relation Notion did not list in full refuses the row.
// A formula whose result has no flat form yields `undefined`, which the source leaves out and counts.
type Value = { value: unknown } | 'truncated';
function valueOf(prop: string, raw: unknown): Value {
  const { type } = z.looseObject({ type: z.string() }).parse(raw);
  switch (type) {
    case 'title':
      return { value: joined(z.object({ title: z.array(plain) }).parse(raw).title) };
    case 'rich_text':
      return { value: joined(z.object({ rich_text: z.array(plain) }).parse(raw).rich_text) };
    case 'number':
      return { value: z.object({ number: z.number().nullable() }).parse(raw).number };
    case 'select':
      return { value: z.object({ select: named.nullable() }).parse(raw).select?.name ?? null };
    case 'status':
      return { value: z.object({ status: named.nullable() }).parse(raw).status?.name ?? null };
    case 'multi_select':
      return { value: z.object({ multi_select: z.array(named) }).parse(raw).multi_select.map((o) => o.name) };
    case 'date':
      // D6: the start, as the API spells it. The end is not copied.
      return { value: z.object({ date: z.looseObject({ start: z.string() }).nullable() }).parse(raw).date?.start ?? null };
    case 'checkbox':
      return { value: z.object({ checkbox: z.boolean() }).parse(raw).checkbox };
    case 'url':
      return { value: z.object({ url: z.string().nullable() }).parse(raw).url };
    case 'email':
      return { value: z.object({ email: z.string().nullable() }).parse(raw).email };
    case 'phone_number':
      return { value: z.object({ phone_number: z.string().nullable() }).parse(raw).phone_number };
    case 'relation': {
      const r = z.object({ relation: z.array(z.looseObject({ id: z.string().min(1) })), has_more: z.boolean() }).parse(raw);
      return r.has_more ? 'truncated' : { value: r.relation.map((x) => x.id) };
    }
    case 'formula': {
      const { formula } = z.object({ formula: z.looseObject({ type: z.string() }) }).parse(raw);
      switch (formula.type) {
        case 'string':
          return { value: z.object({ formula: z.object({ string: z.string().nullable() }) }).parse(raw).formula.string };
        case 'number':
          return { value: z.object({ formula: z.object({ number: z.number().nullable() }) }).parse(raw).formula.number };
        case 'boolean':
          return { value: z.object({ formula: z.object({ boolean: z.boolean().nullable() }) }).parse(raw).formula.boolean };
        case 'date':
          return { value: z.object({ formula: z.object({ date: z.looseObject({ start: z.string() }).nullable() }) }).parse(raw).formula.date?.start ?? null };
        default:
          return { value: undefined }; // no flat form (D6)
      }
    }
    case 'created_time':
      return { value: z.object({ created_time: z.string() }).parse(raw).created_time };
    case 'last_edited_time':
      return { value: z.object({ last_edited_time: z.string() }).parse(raw).last_edited_time };
    case 'unique_id': {
      // D6: the number, or the prefix and number as text when the database gives a prefix.
      const u = z.object({ unique_id: z.object({ prefix: z.string().nullable(), number: z.number() }) }).parse(raw).unique_id;
      return { value: u.prefix ? `${u.prefix}-${u.number}` : u.number };
    }
    default:
      throw apiError('bad_response', `property '${prop}' has type '${type}', which the data source does not declare`);
  }
}

// One page as a row (D7), or the reason the page is refused (D6).
function rowOf(s: Settings, page: z.output<typeof queryPage>): { row: Row } | { refused: string } {
  const row: Row = { page_id: page.id, last_edited_time: page.last_edited_time };
  for (const [prop, column] of Object.entries(s.properties)) {
    if (!Object.hasOwn(page.properties, prop)) throw apiError('bad_response', `page ${page.id} has no value for '${prop}'`);
    const v = valueOf(prop, page.properties[prop]);
    if (v === 'truncated') return { refused: 'property_truncated' };
    row[column] = v.value;
  }
  return { row };
}

// ---- the connector -----------------------------------------------------------------------------

export const notion: Connector<typeof settings> = {
  settings,
  state: cursor,
  version: 1,
  key: KEY,
  pace_ms: limits.pace_ms,
  headers: { 'Notion-Version': NOTION_VERSION }, // D2: every request names the pinned version

  // P4.2 D8: the table must hold every column this connector writes.
  columns: (s) => [...ORBIT_COLUMNS, ...Object.values(s.properties)],

  // D5, D6: the schema read proves the token, the sharing and the properties, and sends nothing billable.
  probe: schemaRequest,

  request(s, _state, rawPage): Request {
    const pos = position.parse(rawPage ?? null);
    // D6: the first request of a run reads the schema, so the run's bound and the property ids are known before a query.
    if (pos === null) return schemaRequest(s);
    const params = new URLSearchParams();
    for (const id of pos.ids) params.append('filter_properties', id); // D2: the mapped properties only
    return {
      method: 'POST',
      url: `${dataSourceUrl(s)}/query?${params.toString()}`,
      body: {
        filter: windowOf(pos),
        sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }], // D3: oldest edit first
        page_size: limits.page_size,
        ...(pos.cursor !== null && { start_cursor: pos.cursor }),
      },
      billable: false,
      repeatable: true,
      answers: [403, 404],
    };
  },

  read(s, rawState, answer, rawPage): Step {
    const cur = cursor.parse(rawState);
    const refusedBy = REFUSED[answer.status];
    if (refusedBy !== undefined) return { records: [], state: cur, more: false, failure: { class: 'forbidden', message: refusedBy } };

    const pos = position.parse(rawPage ?? null);

    // The schema answer: check the properties, then start the run's first query from the watermark (D3, D6).
    if (pos === null) {
      const found = resolve(s, dataSource.parse(answer.body));
      if ('problem' in found) return { records: [], state: cur, more: false, failure: { class: 'config', message: found.problem } };
      return {
        records: [],
        state: cur,
        more: true,
        page: { to: new Date().toISOString(), from: cur?.watermark ?? null, cursor: null, ids: found.ids },
      };
    }

    // A query answer.
    const body = queryAnswer.parse(answer.body);
    // D3: the watermark only moves forward if Notion sorts oldest first. An out-of-order answer is never trusted.
    const ordered = body.results.every((p, i) => i === 0 || Date.parse(body.results[i - 1]!.last_edited_time) <= Date.parse(p.last_edited_time));
    if (!ordered) throw apiError('bad_response', 'the pages are not in the order the query asked for (P4.4 D3)');

    const records: Step['records'] = [];
    const rejected: Reject[] = [];
    for (const page of body.results) {
      const got = rowOf(s, page);
      if ('refused' in got) rejected.push({ source_ref: page.id, reason: got.refused });
      else records.push({ row: got.row, ref: page.id });
    }

    // A refused page still moves the watermark: it was read, and it is counted as a reject, not left to be read again.
    const last = body.results.at(-1)?.last_edited_time;
    const next = last === undefined ? cur : { watermark: last };

    // D3: at the result cap the query ends here. A new query starts from the watermark. If the watermark did not move,
    // more than 10,000 pages share one timestamp, and no query can get past it: the run fails as `stuck`.
    if (body.request_status?.type === 'incomplete') {
      if (body.request_status.reason !== 'query_result_limit_reached') {
        throw apiError('bad_response', `the query is incomplete for another reason (${body.request_status.reason ?? 'none'})`);
      }
      const from = next?.watermark ?? null;
      if (from === pos.from) {
        return {
          records: [],
          state: cur,
          more: false,
          failure: { class: 'stuck', message: 'more than 10,000 pages share one edit time, so the run cannot move past it (P4.4 D3)' },
        };
      }
      return { records, rejected, state: next, more: true, page: { to: pos.to, from, cursor: null, ids: pos.ids } };
    }

    // D3, L2: Notion's cursor continues this query inside the run and is not saved.
    if (body.has_more) {
      if (body.next_cursor === null) throw apiError('bad_response', 'the query has more pages but no next cursor');
      return { records, rejected, state: next, more: true, page: { ...pos, cursor: body.next_cursor } };
    }
    return { records, rejected, state: next, more: false };
  },

  // D5, D6: the probe's answer, read for `orbit check`.
  probeProblem(s, answer) {
    const refusedBy = REFUSED[answer.status];
    if (refusedBy !== undefined) return refusedBy;
    const ds = dataSource.safeParse(answer.body);
    if (!ds.success) return 'the data source answer does not have the documented shape';
    const found = resolve(s, ds.data);
    return 'problem' in found ? found.problem : null;
  },

  // D5: a 429 that says the plan does not allow the request is refused, not paused (the other 429s are paused).
  classify(answer) {
    if (answer.status !== 429) return undefined;
    const parsed = rateLimit.safeParse(answer.body);
    return parsed.success && parsed.data.additional_data?.rate_limit_reason === 'public_api_request_blocked' ? 'forbidden' : undefined;
  },
};

import { notionProvider } from './provider.ts';

export const adapter = { name: 'notion', connectors: { notion }, provider: notionProvider };
