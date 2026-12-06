import { z } from 'zod';
import { type Connector, type Request, type Step } from '../../connector.ts';
import type { Reject } from '../../rejects.ts';
import { limits } from './limits.ts';
import type { Row } from '../../source.ts';

// One Google Sheets tab (or A1 range), copied into one table. Each data row is a row keyed by the columns the job names
// as its key (`key`). Sheets has no change time, so every run reads the whole range and the table is upserted from it:
// rows still in the sheet are updated, but a row deleted from the sheet stays in the table (no delete is sent).
// The first row of the range is the header row. Only the headers named in `properties` are copied.

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const VERSION = 1;

// Refused answers (P4.1 D6). Both are `forbidden` or a config fault, and the message says what to change.
const REFUSED: Record<number, string> = {
  403: 'Google Sheets refused the spreadsheet (403); the token needs a Sheets read scope and the spreadsheet must be shared with that account',
  404: 'Google Sheets cannot find the spreadsheet (404); check spreadsheet_id and share the sheet with the account',
};

// ---- settings ---------------------------------------------------------------------------------

export const settings = z
  .strictObject({
    spreadsheet_id: z.string().regex(/^[A-Za-z0-9_-]{10,}$/, 'a Google spreadsheet id (the part of the URL between /d/ and /edit)'),
    // A tab name, or an A1 range such as "Customers" or "Customers!A:F". The first row is the header row.
    range: z.string().min(1),
    // Sheet header to Cosmos column. Only these headers are read.
    properties: z
      .record(z.string().min(1), z.string().min(1))
      .refine((p) => Object.keys(p).length > 0, 'list at least one header')
      .refine((p) => new Set(Object.values(p)).size === Object.keys(p).length, 'two headers map to one column'),
    // The table key, named by Cosmos column (each must be a mapped column).
    key: z.array(z.string().min(1)).min(1),
  })
  .superRefine((s, ctx) => {
    const columns = new Set(Object.values(s.properties));
    for (const k of s.key) {
      if (!columns.has(k)) ctx.addIssue({ code: 'custom', message: `key column '${k}' is not a mapped column`, path: ['key'] });
    }
    if (new Set(s.key).size !== s.key.length) ctx.addIssue({ code: 'custom', message: 'a key column is named twice', path: ['key'] });
  });
export type Settings = z.output<typeof settings>;

// ---- answers ----------------------------------------------------------------------------------

// Sheets' values.get answer. `values` is absent when the range holds nothing; rows are shorter when trailing cells are empty.
const valuesAnswer = z.looseObject({
  values: z.array(z.array(z.union([z.string(), z.number(), z.boolean()]))).optional(),
});

// ---- helpers ----------------------------------------------------------------------------------

// The read request: the whole range as values, with numbers and booleans unformatted (UNFORMATTED_VALUE).
const valuesRequest = (s: Settings): Request => {
  const params = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' });
  return {
    method: 'GET',
    url: `${API}/${encodeURIComponent(s.spreadsheet_id)}/values/${encodeURIComponent(s.range)}?${params.toString()}`,
    billable: false,
    repeatable: true,
    answers: [403, 404], // read by `read` and `probeProblem`, which name the refusal
  };
};

// Finds the column index of each mapped header in the header row. Returns the problem, or the indexes.
function resolve(s: Settings, header: unknown[]): { index: Map<string, number> } | { problem: string } {
  const index = new Map<string, number>();
  for (const [h, column] of Object.entries(s.properties)) {
    const hits = header.map((v, i) => (v === h ? i : -1)).filter((i) => i >= 0);
    if (hits.length === 0) return { problem: `header '${h}' is not in the first row of '${s.range}'` };
    if (hits.length > 1) return { problem: `header '${h}' appears more than once in '${s.range}'` };
    index.set(column, hits[0]!);
  }
  return { index };
}

// ---- the connector ----------------------------------------------------------------------------

export const sheets: Connector<typeof settings> = {
  settings,
  accepts: ['google'], // reads with a Google account (P6.6 D10)
  // Full read every run: there is no watermark, so the state is empty.
  state: z.null(),
  version: VERSION,
  key: (s) => s.key as [string, ...string[]],
  pace_ms: limits.sheets_pace_ms,

  columns: (s) => Object.values(s.properties),

  probe: valuesRequest,

  request: (s) => valuesRequest(s),

  read(s, _state, answer): Step {
    const refusedBy = REFUSED[answer.status];
    if (refusedBy !== undefined) return { records: [], state: null, more: false, failure: { class: 'forbidden', message: refusedBy } };

    const body = valuesAnswer.parse(answer.body);
    const values = body.values ?? [];
    if (values.length === 0) return { records: [], state: null, more: false };

    const found = resolve(s, values[0]!);
    if ('problem' in found) return { records: [], state: null, more: false, failure: { class: 'config', message: found.problem } };

    const records: Step['records'] = [];
    const rejected: Reject[] = [];
    const seen = new Set<string>();
    values.slice(1).forEach((cells, i) => {
      const sheetRow = i + 2; // the header is row 1 of the range
      const ref = `row ${sheetRow}`;
      const row: Row = {};
      for (const [column, at] of found.index) {
        const v = cells[at];
        row[column] = v === undefined || v === '' ? null : v;
      }
      // A row whose key is blank cannot be stored under a key. It is refused, not guessed at (P4.4 D6 style).
      const key = s.key.map((k) => row[k]);
      if (key.some((v) => v === null)) return rejected.push({ source_ref: ref, reason: 'missing_key' });
      // Two rows with one key would overwrite each other at the table. The first one stays; the later is refused.
      const id = JSON.stringify(key);
      if (seen.has(id)) return rejected.push({ source_ref: ref, reason: 'duplicate_key' });
      seen.add(id);
      records.push({ row, ref });
    });

    return { records, rejected, state: null, more: false };
  },

  probeProblem(s, answer) {
    const refusedBy = REFUSED[answer.status];
    if (refusedBy !== undefined) return refusedBy;
    const parsed = valuesAnswer.safeParse(answer.body);
    if (!parsed.success) return 'the values answer does not have the documented shape';
    const values = parsed.data.values ?? [];
    if (values.length === 0) return null; // an empty range is valid; there are simply no rows yet
    const found = resolve(s, values[0]!);
    return 'problem' in found ? found.problem : null;
  },
};
