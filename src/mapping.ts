import { z } from 'zod';
import type { Table } from './destination.ts';
import type { Row } from './source.ts';

// P2.3. A pure function of the row and the run's table (as the destination describes it): rename, drop fields the table
// does not have, type CSV strings, check the key. The destination owns the rest of type validation.

export interface Rejection {
  batch_index: number;
  reason: 'missing_key' | 'bad_value';
  field?: string; // a column name, never a value
}

export interface Mapper {
  // `index[i]` is the batch position of `rows[i]`, so the runner can find its source_ref.
  map(rows: Row[]): { rows: Row[]; index: number[]; rejected: Rejection[] };
  // Source field names that are not table columns, seen so far in this run (one warning per run, D1).
  dropped(): string[];
}

// Column types are grouped by how a CSV cell must parse. First match wins; anything else is text.
type Kind = 'integer' | 'float' | 'boolean' | 'text';
const KINDS: [RegExp, Kind][] = [
  [/^(u?(tiny|small|medium|big)?int(eger)?\d*|(big|small)?serial)$/i, 'integer'],
  [/^(double|float|real|numeric|decimal)/i, 'float'],
  [/^bool(ean)?$/i, 'boolean'],
];
const kindOf = (type: string): Kind => KINDS.find(([re]) => re.test(type))?.[1] ?? 'text';

// Strict on purpose: "abc" for an integer, or "True" for a boolean, rejects the row (D2).
const parsers: Record<Kind, z.ZodType> = {
  integer: z.string().regex(/^[+-]?\d+$/).transform(Number),
  float: z.string().regex(/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i).transform(Number),
  boolean: z.enum(['true', 'false']).transform((s) => s === 'true'),
  text: z.string(),
};
// An empty CSV cell is null, whatever the column type.
const cell = (type: string) => z.union([z.literal('').transform(() => null), parsers[kindOf(type)]]);

// Without columns (P7.4 D5) nothing is dropped and nothing is typed: the source's values go out as the source made them.
export function rowMapper(
  d: Pick<Table, 'key' | 'columns'>,
  opts: { rename?: Record<string, string>; typed: boolean },
): Mapper {
  const columns = d.columns && new Set(d.columns.map((c) => c.name));
  const rename = new Map(Object.entries(opts.rename ?? {}));
  // Optional, so a field the source did not send stays absent: rows are never padded with null (D3).
  const typed = d.columns && z.object(Object.fromEntries(d.columns.map((c) => [c.name, cell(c.type).optional()])));
  const dropped = new Set<string>();

  return {
    map(rows) {
      const out: Row[] = [];
      const index: number[] = [];
      const rejected: Rejection[] = [];
      rows.forEach((raw, batch_index) => {
        const kept: Row = {};
        for (const [field, value] of Object.entries(raw)) {
          const name = rename.get(field) ?? field;
          if (!columns || columns.has(name)) kept[name] = value;
          else dropped.add(field);
        }

        let row: Row = kept;
        if (opts.typed && typed) {
          const parsed = typed.safeParse(kept);
          if (!parsed.success) {
            rejected.push({ batch_index, reason: 'bad_value', field: String(parsed.error.issues[0]?.path[0]) });
            return;
          }
          row = parsed.data;
        }

        // Checked after typing, so an empty CSV key cell counts as missing (D4).
        const missing = d.key.find((k) => row[k] === undefined || row[k] === null);
        if (missing !== undefined) rejected.push({ batch_index, reason: 'missing_key', field: missing });
        else {
          out.push(row);
          index.push(batch_index);
        }
      });
      return { rows: out, index, rejected };
    },
    dropped: () => [...dropped],
  };
}
