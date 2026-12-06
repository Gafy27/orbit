import { z } from 'zod';
import { OrbitError } from './error.ts';
import type { Reject } from './rejects.ts';
import type { Json, Row } from './source.ts';

// P4.1 D2. A connector answers six questions; the API source and the API client rely on nothing else.

// D6: every API failure carries exactly one class. The class is logged as `details.class`.
export const failureClass = z.enum([
  'config',
  'auth',
  'forbidden',
  'quota',
  'rate_limited',
  'upstream',
  'outcome_unknown',
  'job_expired',
  'bad_response',
  'stuck',
  'billable_dry_run', // D5 addition: a dry run met a billable request and did not send it
]);
export type FailureClass = z.infer<typeof failureClass>;

// Every failure in the API path is an OrbitError of where `source`; the class travels in `details`.
export const apiError = (cls: FailureClass, message: string): OrbitError =>
  new OrbitError(cls === 'config' ? 'config' : 'source', message, { details: { class: cls } });

// D2 Next request. `billable` and `repeatable` drive D3 and L2; the client never guesses them.
export interface Request {
  method: 'GET' | 'POST';
  url: string; // absolute; the query string is never logged (D3)
  body?: Json;
  billable: boolean; // costs credits or allowance; not sent by check or dry run (D5)
  repeatable: boolean; // safe to send again when the answer is lost (L2)
  answers?: number[]; // P4.3 D9: statuses the connector reads itself, such as a 404 on a job; the client does not throw on them
}

// A non-network answer. `body` is parsed JSON, or undefined when the body is empty or not JSON.
export interface Answer {
  status: number;
  body: unknown;
}

// D2 Interpretation. `state` is the cursor content after this answer. `more` says another request follows.
export interface Step {
  records: { row: Row; ref: string }[]; // `ref` identifies the record for the rejects file; never the body (P3.1 D3)
  state: Json;
  more: boolean;
  wait_ms?: number; // a pause before the next request, such as a job poll
  counters?: Record<string, number>; // added to the run summary, such as credits_used (P4.1 D6)
  // P4.3 D3, D5: the run fails with this class. The source saves `state` first, so a dead handle is cleared (L1).
  failure?: { class: FailureClass; message: string };
  // P4.4 D6: records the connector refuses, such as a relation the API truncated. The runner counts them as rejects (P3.1 D3).
  rejected?: Reject[];
  // P4.4 L2: the in-run position, handed to the next request of this run and never saved. Absent: nothing to resume.
  page?: Json;
}

// A key that depends on settings. Declared as a method so it is checked bivariantly, like the other connector methods:
// a connector for one settings schema can then sit in the registry typed by the general schema.
type KeyFor<S extends z.ZodType> = { keyFor(settings: z.output<S>): [string, ...string[]] }['keyFor'];

// D2 is one object. `settings` is the connector's own zod schema for the job's keys; unknown keys are errors (D1).
export interface Connector<S extends z.ZodType = z.ZodType> {
  settings: S;
  // P9.1 D3: the OAuth provider kinds whose connected account this connector reads. Absent: it reads none.
  accepts?: readonly string[];
  // D4: the cursor content, validated on every read. `version` is stored beside it; another version starts over.
  state: z.ZodType<Json>;
  version: number;
  // P4.2 D2: the fields that identify a record, named as the table's key columns. The table must declare exactly these.
  // A function when the key depends on the job's settings (P4.3: a map row keys on `url`, a crawl row on `source_url`).
  key: [string, ...string[]] | KeyFor<S>;
  // D3: the minimum gap between two requests this connector sends.
  pace_ms: number;
  // Extra headers on every request, such as a pinned API version. The bearer token is added by the client.
  headers?: Record<string, string>;
  // D5: a free request that proves the credential and the settings. `check` and dry runs send only this.
  probe(settings: z.output<S>): Request;
  // `page` is the in-run position from the last step (P4.4 L2); null at the start of a run.
  request(settings: z.output<S>, state: Json | null, page?: Json | null): Request;
  read(settings: z.output<S>, state: Json | null, answer: Answer, page?: Json | null): Step;
  // P4.4 D6: the reason a probe answer is not usable, or null. `check` reports it as the source's reason.
  probeProblem?(settings: z.output<S>, answer: Answer): string | null;
  // P4.2 D8: every column the connector writes. The table must hold each of them, as it must hold a mapped column.
  columns?(settings: z.output<S>): string[];
  // D6: the class of a non-success answer the connector knows better than the defaults in the client.
  classify?(answer: Answer): FailureClass | undefined;
  // P4.3 D4: the worst-case spend of one run, named by the connector (for example `worst_case_credits`). `check` prints it.
  estimate?(settings: z.output<S>): Record<string, number>;
}

// The key for one job: a fixed key, or the connector's key for these settings.
export const keyOf = <S extends z.ZodType>(c: Connector<S>, settings: z.output<S>): [string, ...string[]] =>
  typeof c.key === 'function' ? c.key(settings) : c.key;
