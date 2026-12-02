import { z } from 'zod';

// Field shapes shared by the job file and by every connector's settings. Secrets are never values here: they are
// named by an environment variable (P1.1 D3).
export const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name');
export const name = z.string().min(1);
export const names = z.array(name).min(1);
export const httpUrl = z.url({ protocol: /^https?$/ });
// A URL that carries a credential must be HTTPS, or HTTP to this machine (the same rule as the HTTP connector, P7.4).
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const secureUrl = httpUrl.refine((u) => {
  const url = new URL(u);
  return url.protocol === 'https:' || LOOPBACK.has(url.hostname);
}, 'https, or http to a loopback address');
// An endpoint never carries a credential in its URL: the secret is named by an environment variable (P1.1 D3, P7.5 D3).
export const endpointUrl = secureUrl.refine((u) => {
  const { username, password } = new URL(u);
  return !username && !password;
}, 'no credentials in the URL; use token_env');

// P7.5 D1. `{field}` in a URL or header value is a field of the record. The one place the placeholder syntax is spelled out.
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
export const placeholders = (template: string): string[] => [...template.matchAll(PLACEHOLDER)].map((m) => m[1] ?? '');
export const fillPlaceholders = (template: string, value: (field: string) => string): string =>
  template.replace(PLACEHOLDER, (_all, field: string) => value(field));

// The origin a template goes to, with each placeholder read as a plain letter. Placeholders never reach the scheme,
// host or port (P7.5 D4), so this is the origin every filled URL has.
export const originOf = (template: string): string => new URL(fillPlaceholders(template, () => 'x')).origin;

// A URL that may hold placeholders in its path or query, never in its scheme, host or port (P7.5 D1, D4).
export const urlTemplate = z.string().superRefine((t, ctx) => {
  const authority = /^[^:/?#]+:\/\/[^/?#]*/.exec(t)?.[0] ?? '';
  if (authority.includes('{')) {
    return ctx.addIssue({ code: 'custom', message: 'placeholders go in the path or query, never the scheme, host or port' });
  }
  if (/[{}]/.test(fillPlaceholders(t, () => ''))) {
    return ctx.addIssue({ code: 'custom', message: 'a placeholder is a field name in braces, such as {id}' });
  }
  const plain = endpointUrl.safeParse(fillPlaceholders(t, () => 'x'));
  if (!plain.success) ctx.addIssue({ code: 'custom', message: plain.error.issues[0]?.message ?? 'not a valid URL' });
});

// RFC 9110 token characters: the only header names that can be sent at all.
export const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'an HTTP header name');
// Orbit sets these itself: the body mode picks Content-Type and the auth kind picks Authorization (P7.5 D2).
export const isAuthHeader = (name: string): boolean => name.toLowerCase() === 'authorization';
export const isOwnHeader = (name: string): boolean => isAuthHeader(name) || name.toLowerCase() === 'content-type';

// A registry entry: a connector's settings schema, whose `type` literal names it (P7.1 D2).
export interface Registered {
  settings: z.ZodObject;
}

// `type` picks one connector's schema. The choices are the registry's keys, so the core never lists a connector.
// A missing or unknown type is a config error that says what the choices are (P7.1 D3).
export function byType<R extends Record<string, Registered>>(what: string, registry: R) {
  const known = Object.keys(registry).join(', ');
  const options = Object.values(registry).map((c) => c.settings) as [R[keyof R]['settings'], ...R[keyof R]['settings'][]];
  return z.discriminatedUnion('type', options, {
    error: (issue) => {
      const type = (issue.input as { type?: unknown } | undefined)?.type;
      return type === undefined
        ? `${what}.type is required (one of: ${known})`
        : `unknown ${what} type '${String(type)}' (one of: ${known})`;
    },
  });
}
