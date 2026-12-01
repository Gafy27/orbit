import { z } from 'zod';
import type { Row } from './source.ts';

// P4.2 D3. A record is flat: a scalar, or an array of scalars. Connectors flatten their own answers; this guard keeps
// a nested value out of a row whatever a connector sends. Timestamps are text, as the API spells them (ISO 8601).
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const flatValue = z.union([scalar, z.array(scalar)]);

// The row without the values that have no flat form, and how many were left out. The caller counts them (D3).
export function flatten(row: Row): { row: Row; left_out: number } {
  const kept: Row = {};
  let left_out = 0;
  for (const [name, value] of Object.entries(row)) {
    if (flatValue.safeParse(value).success) kept[name] = value;
    else left_out++;
  }
  return { row: kept, left_out };
}
