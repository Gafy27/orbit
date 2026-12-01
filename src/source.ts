import type { Env, Job } from './config.ts';
import type { Describe } from './cosmos.ts';
import { apiSource } from './sources/api.ts';
import { postgresSource } from './sources/pg.ts';
import { s3Source } from './sources/s3.ts';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Row = Record<string, unknown>;

// One batch as a source reads it. `refs[i]` says where `rows[i]` came from, for the rejects file (P3.1 D3).
// It is never the row body. `lag_seconds` is set only for timestamp watermarks (P3.1 D1).
export interface Batch {
  rows: Row[];
  refs: string[];
  cursorAfter: Json;
  lag_seconds?: number;
}

// A row the sink is about to send, with where it came from.
export interface Item {
  row: Row;
  source_ref: string;
}

// The only interface in Orbit: the only part with more than one implementation (D1).
// `cursorAfter` is opaque to the runner, which stores it as-is once the batch is acknowledged.
export interface Source {
  // `dryRun` (P4.1 D5): the source sends nothing that costs money. Only API sources read it.
  batches(after: Json | null, opts?: { dryRun?: boolean }): AsyncIterable<Batch>;
  // `orbit check` only: why the source cannot be read as configured, or null. Reads no rows for the sink.
  check?(): Promise<string | null>;
  // Counters for the run's summary line, such as requests and waited_ms (P4.1 D6).
  stats?(): Record<string, number>;
  // P4.3 D4: the worst-case spend of one run, for `orbit check`. Sends nothing.
  estimate?(): Record<string, number>;
  // P4.2 D2, D4, D8: why the table cannot take this source's records as described, or null. `orbit check` and run start.
  tableProblem?(d: Describe): string | null;
}

// The config's discriminated union is exhaustive here, so a new source type fails to compile until it is wired in.
export function openSource(job: Job, env: Env): Source {
  switch (job.source.type) {
    case 'postgres':
      return postgresSource(job, job.source, env);
    case 's3':
      return s3Source(job, job.source);
    case 'api':
      return apiSource(job, job.source, env);
  }
}
