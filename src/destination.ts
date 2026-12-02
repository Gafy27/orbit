import type { z } from 'zod';
import type { Env, Job } from './config.ts';
import type { DestinationDeclaration, DestinationSyncMode } from './contract.ts';
import { cosmosDestination } from './destinations/cosmos.ts';
import { httpDestination } from './destinations/http.ts';
import { riftDestination } from './destinations/rift.ts';
import type { RetryNotice } from './http.ts';
import type { Reject } from './rejects.ts';
import type { Json, Payload } from './source.ts';
import { byType, type Registered } from './schema.ts';

export type { RetryNotice } from './http.ts';

// P7.1 D1. The core's whole view of a destination: a table it can describe, a plan, and a send. Nothing here names a
// product. A connector may keep more on its own table (a lake's kind, a schema revision, a commit); the core reads only these.

export interface Column {
  name: string;
  type: string;
}

export interface Table {
  key: string[];
  // Absent when the destination has no schema to describe (P7.4 D5): every source field is then sent as it is.
  columns?: Column[];
  // P7.2 D3: what this table accepts and the sync modes it offers. The core resolves the job's catalog against these.
  declaration: DestinationDeclaration;
  // P7.2 D3: the most one Write may carry. Connector-owned: the core splits batches to fit, never above these.
  max_batch: { rows: number; bytes: number };
}

// What one batch did. `rejected` items are refused by the destination, not sent; the runner decides what that costs (P3.1 D3).
export interface Sent {
  sent: number;
  key_exists: number;
  rejected: Reject[];
}

// The requests a batch becomes, in send order, and the items that cannot be sent at all. Makes no request.
export interface Plan {
  requests: Payload[][];
  rejected: Reject[];
  // What a dry run shows of each request beyond the core's own preview (P3.1 D2): for HTTP, the method, the redacted URL,
  // the header names and the exact body size. One entry per request, when the connector has more to say.
  details?: Record<string, Json>[];
}

// P7.2 D3, D6: what a batch is written as, and the cursor the destination may record with it. `cursor_after` is opaque
// to the destination; a connector that acknowledges by commit (Rift, P6.4 D5) carries it in that commit.
export interface SendOpts {
  sync_mode: DestinationSyncMode;
  cursor_after: Json;
  // P3.1 D3, P7.7 D3: how many more rows this batch may reject before the run fails. A connector that sends several
  // requests stops sending once it would pass that. Absent: no limit.
  reject_room?: number;
}

// The seams the runner passes in: the HTTP function and retry policy are test seams; onRetry feeds the run's counters.
// `collection_target` is the destination-specific target of the one collection the run takes (P7.2 D4): a Cosmos table,
// a Rift path prefix. Absent, the job's own target is used.
export interface DestinationOpts {
  fetch?: typeof fetch;
  retry?: Record<string, unknown>;
  onRetry?: (n: RetryNotice) => void;
  collection_target?: string;
  // The job's name. An HTTP idempotency key is derived from it (P7.6 D4); set by openDestination, never by a caller.
  job?: string;
}

// The whole destination contract. Methods (not properties) so a connector typed for its own items fits the general one.
export interface Destination {
  // Read-only: the table, its declaration and its limits, as the destination sees them. The first call of every run (P1.2 D1).
  describe(): Promise<Table>;
  // What `orbit check` adds to its line, beyond the shared fields and the declaration.
  summary(table: Table): Record<string, Json>;
  // The requests a batch would become. Dry runs use this; it sends nothing.
  plan(table: Table, items: Payload[], sync_mode: DestinationSyncMode): Plan;
  // Sends one batch and says what was acknowledged. The runner saves the cursor only after this returns (P1.3 D2).
  send(table: Table, items: Payload[], opts: SendOpts): Promise<Sent>;
  // Printed once by a dry run: what a preview cannot prove.
  note: string;
}

// A connector: its settings schema (the target's keys, `type` included) and how to open it.
export interface DestinationConnector<S extends z.ZodObject = z.ZodObject> extends Registered {
  settings: S;
  open(settings: z.output<S>, env: Env, opts: DestinationOpts): Destination;
}

// One entry per destination type. A job's `target.type` must be a key; the config reads the schemas from here.
export const DESTINATIONS = { cosmos: cosmosDestination, rift: riftDestination, http: httpDestination };

export const targetSchema = byType('target', DESTINATIONS);

// The destination a job names. Its type was checked by the config, so the lookup always finds a connector.
export function openDestination(job: Job, env: Env, opts: DestinationOpts = {}): Destination {
  const connector: DestinationConnector = DESTINATIONS[job.target.type];
  return connector.open(job.target, env, { ...opts, job: job.name });
}
