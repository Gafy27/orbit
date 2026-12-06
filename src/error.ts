// One error type. `where` says which part failed and fixes the exit code (P1.1 D5).
// `auth`: a person's grant is missing or dead; the message names the `orbit auth` command that fixes it (P6.6 D7).
// `lease`: a worker lost its job's lease mid-run (P8.6 D2). `stopped`: a stop was asked and the run ends at a batch boundary (P8.6 D6).
export type Where = 'config' | 'locked' | 'source' | 'mapping' | 'destination' | 'rejects' | 'state' | 'auth' | 'internal' | 'lease' | 'stopped';

// Every failure that is not config or a held lock is exit 1 (P1.1 D5).
const EXIT: Record<Where, 1 | 2 | 3> = {
  config: 2, locked: 3, source: 1, mapping: 1, destination: 1, rejects: 1, state: 1, auth: 1, internal: 1, lease: 1, stopped: 1,
};

// `details` are extra fields for the failure log line (e.g. a destination's code and hint).
export class OrbitError extends Error {
  where: Where;
  details?: Record<string, unknown>;

  constructor(where: Where, message: string, options?: ErrorOptions & { details?: Record<string, unknown> }) {
    super(message, options);
    this.where = where;
    this.details = options?.details;
  }

  get exit(): 1 | 2 | 3 {
    return EXIT[this.where];
  }
}

export const toOrbitError = (e: unknown): OrbitError =>
  e instanceof OrbitError
    ? e
    : new OrbitError('internal', e instanceof Error ? e.message : String(e), { cause: e });

export const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
