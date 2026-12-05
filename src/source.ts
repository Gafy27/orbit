import { z } from 'zod';
import type { Env, Job } from './config.ts';
import type { SourceCollection } from './contract.ts';
import type { Log } from './grant.ts';
import type { Table } from './destination.ts';
import type { Reject } from './rejects.ts';
import type { Integration } from './providers.ts';
import { apiOpen, apiSettings } from './sources/api.ts';
import { postgresSettings, postgresSource } from './sources/pg.ts';
import { s3Settings, s3Source } from './sources/s3.ts';
import { gdriveSettings, gdriveSource } from './sources/gdrive.ts';
import { gmailSettings, gmailSource } from './sources/gmail.ts';
import { byType, type Registered } from './schema.ts';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Row = Record<string, unknown>;

// One batch as a source reads it. `refs[i]` says where `rows[i]` came from, for the rejects file (P3.1 D3).
// It is never the row body. `lag_seconds` is set only for timestamp watermarks (P3.1 D1).
export interface Batch {
  rows: Row[];
  refs: string[];
  cursorAfter: Json;
  lag_seconds?: number;
  // P6.1 D5. A file source sets these instead of rows: the bytes are on disk, and the sink takes the changes as they are.
  files?: FileItem[];
  // P6.1 D6. Files the source could not read. They are rejected like rows, and their state is not recorded, so a later run tries again.
  rejected?: Reject[];
}

// A row the sink is about to send, with where it came from.
export interface Item {
  row: Row;
  source_ref: string;
}

// P6.1 D3, P7.1 D1: a file batch carries changes to files, never rows. Bytes stay on disk (`local_path`). `path` is the
// file's path under the source's root, folders joined by "/", with any "/" inside a name already escaped by the source.
// `moved` marks a removal that is only the old half of a rename or move: the file still exists, so a sink always drops it.
export const fileChange = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('put'), path: z.string().min(1), local_path: z.string().min(1) }),
  z.strictObject({ op: z.literal('remove'), path: z.string().min(1), moved: z.boolean().default(false) }),
]);
export type FileChange = z.output<typeof fileChange>;

// A file change the sink is about to apply, with where it came from (`source_ref`, as for Item).
export const fileItem = z.strictObject({ change: fileChange, source_ref: z.string().min(1) });
export type FileItem = z.output<typeof fileItem>;

// What a destination is handed: a row (Item) or a file change (FileItem). A destination accepts only the kind it declares.
export type Payload = Item | FileItem;

// The only interface in Orbit: the only part with more than one implementation (D1).
// `cursorAfter` is opaque to the runner, which stores it as-is once the batch is acknowledged.
export interface Source {
  // `dryRun` (P4.1 D5): the source sends nothing that costs money. Only API sources read it.
  // `batch_rows` (P6.1 D5): the most items one batch may carry, from the destination's own limit. A source may use less.
  batches(after: Json | null, opts?: { dryRun?: boolean; batch_rows?: number }): AsyncIterable<Batch>;
  // `orbit check` only: why the source cannot be read as configured, or null. Reads no rows for the sink.
  check?(): Promise<string | null>;
  // Counters for the run's summary line, such as requests and waited_ms (P4.1 D6).
  stats?(): Record<string, number>;
  // P4.3 D4: the worst-case spend of one run, for `orbit check`. Sends nothing.
  estimate?(): Record<string, number>;
  // P7.2 D1: the collections this source offers, read from its own configuration. Sends nothing.
  catalog(): SourceCollection[];
  // P4.2 D2, D8: why the table cannot take this source's records as described, or null. `orbit check` and run start.
  tableProblem?(t: Table): string | null;
  // Every value arrives as text, so the mapper types it from the table (P2.3 D2).
  valuesAreStrings?: boolean;
}

// A source connector: its settings schema (the `source:` block, `type` included), the shortest gap it allows between
// scheduled runs (P5.1 D7; the connector's own floor, not a table here), and how to open it.
export interface SourceConnector<S extends z.ZodObject = z.ZodObject> extends Registered {
  settings: S;
  floorSeconds: number;
  open(job: Job, cfg: z.output<S>, env: Env, opts: SourceOpts): Source;
}

// What a source may need beyond its own block: where the vault keeps accounts and which integrations the config names
// (P6.6, P6.7 D2), the run's log and shutdown signal. The seams (fetch, retry) are test hooks, as for the destinations.
export interface SourceOpts {
  stateDir: string;
  integrations: Record<string, Integration>;
  log?: Log;
  stop?: AbortSignal;
  fetch?: typeof fetch;
  retry?: unknown;
}

// One entry per source type. Adding a source is one entry here and one module; the config and the loop follow.
export const SOURCES = {
  postgres: { settings: postgresSettings, floorSeconds: 1, open: postgresSource },
  s3: { settings: s3Settings, floorSeconds: 1, open: s3Source },
  api: { settings: apiSettings, floorSeconds: 1, open: apiOpen },
  gdrive: { settings: gdriveSettings, floorSeconds: 1, open: gdriveSource },
  // One request per message, every run (full refresh): a faster schedule would spend the mailbox's quota on re-reads.
  gmail: { settings: gmailSettings, floorSeconds: 60, open: gmailSource },
};

export const sourceSchema = byType('source', SOURCES);

// The job's source, opened. The config checked its type, so the lookup always finds a connector.
// No accounts and no integrations: a source that needs either fails with a config error before it reads anything.
const NO_SOURCE_OPTS: SourceOpts = { stateDir: '', integrations: {} };

export function openSource(job: Job, env: Env, opts: SourceOpts = NO_SOURCE_OPTS): Source {
  const connector: SourceConnector = SOURCES[job.source.type];
  return connector.open(job, job.source, env, opts);
}
