// P8.2 D3. One error type for the control API and the host routes (P8.5). A code names its HTTP status once; the router turns it
// into { error: { code, message } }. Kept apart from control_api.ts so the host module can throw it without an import cycle.

export const STATUS = { invalid: 422, unauthorized: 401, forbidden: 403, not_found: 404, unavailable: 503, internal: 500 } as const;
export type Code = keyof typeof STATUS;

export class ApiError extends Error {
  code: Code;

  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

export const notFound = () => new ApiError('not_found', 'no such resource');
