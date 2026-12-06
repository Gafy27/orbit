import { adapter as cosmos } from './cosmos/index.ts';
import { adapter as firecrawl } from './firecrawl/index.ts';
import { adapter as google } from './google/index.ts';
import { adapter as notion } from './notion/index.ts';
import { adapter as rift } from './rift/index.ts';
import type { Adapter } from './types.ts';

export type { Adapter } from './types.ts';

// P9.1 D2. The only file that lists adapters. test/architecture.test.ts keeps this list equal to the folders (D7).
// Load order: load the registry (this file, or any core module that reads it) before a product's own module. A product module
// loaded first reaches this file mid-load: Google's modules do, through grant.ts and providers.ts, and fail with a TDZ error.
export const ADAPTERS = [cosmos, rift, google, notion, firecrawl];

type Kind = 'destinations' | 'sources' | 'connectors';
// The entries of one kind, typed per adapter: each adapter's own literal type survives the merge (an intersection of them).
type Part<A, K extends Kind> = A extends { [P in K]: infer R } ? R : never;
type Intersect<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;
export type Merged<K extends Kind> = Intersect<Part<(typeof ADAPTERS)[number], K>>;

// Core builds each registry by merging the adapters' entries. A key two adapters both name is a load-time error (D7.5).
export function merged<K extends Kind>(kind: K): Merged<K> {
  // Each adapter is checked against the shape here, not where it is declared: checked there, the types would form a cycle.
  const list: readonly Adapter[] = ADAPTERS;
  const out: Record<string, unknown> = {};
  for (const a of list) {
    for (const [key, entry] of Object.entries(a[kind] ?? {})) {
      if (key in out) throw new Error(`${kind} '${key}' is named by two adapters`);
      out[key] = entry;
    }
  }
  return out as Merged<K>;
}
