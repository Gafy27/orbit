// One error type. `where` says which part failed and fixes the exit code (P1.1 D5).
export type Where = 'config' | 'locked' | 'source' | 'mapping' | 'cosmos' | 'rejects' | 'state' | 'internal';

// Every failure that is not config or a held lock is exit 1 (P1.1 D5).
const EXIT: Record<Where, 1 | 2 | 3> = {
  config: 2, locked: 3, source: 1, mapping: 1, cosmos: 1, rejects: 1, state: 1, internal: 1,
};

// `details` are extra fields for the failure log line (e.g. Cosmos code and hint).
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
