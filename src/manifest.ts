import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cron, duration } from './config.ts';
import { configuredCollection } from './contract.ts';
import { DESTINATIONS } from './destination.ts';
import { PROVIDER_KINDS } from './providers.ts';
import { SOURCES } from './source.ts';
import { lowerSecrets } from './secrets.ts';
import { identifier, INTEGRATION_MODES, ROLES } from './service_schema.ts';

// P8.3 D2–D4. A manifest is a list of documents: `kind`, `name`, `spec`, and a Connection's `role`. The CLI validates a file
// with this module before it sends anything; the API validates again, because it never trusts a client. The rules live here once.

// The manifest kinds, and the plural each is read and deleted by (`orbit get jobs`, `GET /v1/jobs`).
export const RESOURCE_KINDS = { jobs: 'Job', connections: 'Connection', integrations: 'Integration' } as const;
export type Resource = keyof typeof RESOURCE_KINDS;
export type DocKind = (typeof RESOURCE_KINDS)[Resource];
export const RESOURCES = Object.keys(RESOURCE_KINDS) as Resource[];
const RESOURCE_OF = Object.fromEntries(RESOURCES.map((r) => [RESOURCE_KINDS[r], r])) as Record<DocKind, Resource>;
export const resourceOf = (kind: DocKind): Resource => RESOURCE_OF[kind];

// A reference to a stored secret is the only way a secret appears in a document (P8.4 D1). Its value is never here.
const secretRef = z.strictObject({ secret: identifier });
// A job names its connections; their settings are on the connection documents (P8.1 D2).
const connectionRef = z.looseObject({ connection: identifier });
const durationText = z.string().refine((s) => duration.safeParse(s).success, 'a duration such as 30s, 5m, 1h or 1d');

const jobDoc = z.strictObject({
  kind: z.literal('Job'),
  name: identifier,
  spec: z
    .strictObject({
      interval: durationText.optional(),
      schedule: cron.optional(),
      manual: z.boolean().default(false),
      batch_size: z.number().int().positive().default(1000),
      max_rejects_per_run: z.number().int().nonnegative().default(0),
      mapping: z.record(z.string(), z.string()).optional(),
      collections: z.array(configuredCollection).min(1).optional(),
      source: connectionRef,
      target: connectionRef,
    })
    .superRefine((j, ctx) => {
      if (j.interval !== undefined && j.schedule !== undefined) {
        ctx.addIssue({ code: 'custom', message: 'set interval or schedule, not both', path: ['schedule'] });
      }
      if (j.manual && (j.interval !== undefined || j.schedule !== undefined)) {
        ctx.addIssue({ code: 'custom', message: 'a manual job has no interval or schedule', path: ['manual'] });
      }
    }),
});

// P8.4 D1. A connection's spec is its connector's settings. Each field it sets is checked against that field's own zod schema,
// after a secret reference is lowered to the `_env` name the connector reads. The fields a job supplies (a table, a key) are
// checked when a run resolves the job, because only then are all of a connector's fields present (P8.4 D4).
const connectionDoc = z
  .strictObject({
    kind: z.literal('Connection'),
    name: identifier,
    role: z.enum(ROLES),
    spec: z.looseObject({ type: z.string() }),
  })
  .superRefine((c, ctx) => {
    const registry: Record<string, { settings: z.ZodObject }> = c.role === 'source' ? SOURCES : DESTINATIONS;
    const type = c.spec.type;
    if (!Object.hasOwn(registry, type)) {
      ctx.addIssue({
        code: 'custom',
        path: ['spec', 'type'],
        message: `unknown ${c.role} type '${type}' (one of: ${Object.keys(registry).join(', ')})`,
      });
      return;
    }
    const shape = registry[type]?.settings.shape ?? {};
    let lowered: Record<string, unknown>;
    try {
      lowered = lowerSecrets(c.spec);
    } catch (e) {
      ctx.addIssue({ code: 'custom', path: ['spec'], message: (e as Error).message });
      return;
    }
    for (const [field, value] of Object.entries(lowered)) {
      const checked = Object.hasOwn(shape, field) ? shape[field]?.safeParse(value) : undefined;
      if (checked === undefined) {
        ctx.addIssue({ code: 'custom', path: ['spec', field], message: `not a ${type} setting` });
      } else if (!checked.success) {
        ctx.addIssue({ code: 'custom', path: ['spec', field], message: checked.error.issues[0]?.message ?? 'not a valid value' });
      }
    }
  });

const integrationDoc = z.strictObject({
  kind: z.literal('Integration'),
  name: identifier,
  spec: z
    .strictObject({
      provider: z.enum(PROVIDER_KINDS),
      mode: z.enum(INTEGRATION_MODES).default('native'),
      client_id: z.string().min(1),
      client_secret: secretRef,
      scopes: z.array(z.string().min(1)).default([]),
      redirect_uris: z.array(z.url()).default([]),
    })
    .refine((s) => s.mode === 'native', { message: 'brokered integrations are P8.7', path: ['mode'] }),
});

export const documentSchema = z.discriminatedUnion('kind', [connectionDoc, integrationDoc, jobDoc]);
export type Document = z.output<typeof documentSchema>;

// ---- `_env` (P8.3 D3): an environment variable's name is a file-mode setting, never a stored value. Every `*_env` field is
// refused, and the message names the field and the `{ secret }` that replaces it.

function envProblems(v: unknown, path: string[] = []): string[] {
  if (typeof v !== 'object' || v === null) return [];
  return Object.entries(v).flatMap(([key, value]) => {
    const here = [...path, key];
    if (!key.endsWith('_env')) return envProblems(value, here);
    const field = key.slice(0, -'_env'.length);
    const env = String(value);
    const secret = env.toLowerCase();
    return [
      `${here.join('.')}: an environment name is not stored; write ${field}: { secret: ${secret} } and run orbit secret set ${secret} --from-env ${env}`,
    ];
  });
}

// Checks raw documents. Returns the valid ones (with defaults filled in) and one problem line per fault. A label names a
// document in the problem lines, so the CLI can say which file it came from.
export function readDocuments(
  raws: unknown[],
  label: (i: number) => string = (i) => `document ${i + 1}`,
): { docs: Document[]; problems: string[] } {
  const docs: Document[] = [];
  const problems: string[] = [];
  raws.forEach((raw, i) => {
    const where = label(i);
    const env = envProblems(raw);
    if (env.length > 0) {
      problems.push(...env.map((p) => `${where}: ${p}`));
      return;
    }
    const parsed = documentSchema.safeParse(raw);
    if (!parsed.success) {
      problems.push(...parsed.error.issues.map((x) => `${where}${x.path.length ? ` ${x.path.join('.')}` : ''}: ${x.message}`));
      return;
    }
    docs.push(parsed.data);
  });
  const seen = new Set<string>();
  for (const d of docs) {
    const id = `${d.kind}/${d.name}`;
    if (seen.has(id)) problems.push(`${id} is given more than once`);
    seen.add(id);
  }
  return { docs, problems };
}

// ---- identity and diff (P8.3 D4): a spec is unchanged when its canonical JSON is the same, so key order and comments do not count.

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (isPlain(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

// The part of a document that is compared: a connection's role and spec, or a job's or integration's spec.
export const bodyOf = (d: { role?: unknown; spec: unknown }) => ({ role: d.role, spec: d.spec });
export const specHash = (body: unknown): string => createHash('sha256').update(canonical(body)).digest('hex');

export interface Change {
  path: string;
  from: unknown;
  to: unknown;
}

// The leaves that differ, by dotted path. Objects are compared key by key; every other value is compared whole.
export function changes(from: unknown, to: unknown, path = ''): Change[] {
  if (isPlain(from) && isPlain(to)) {
    const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort();
    return keys.flatMap((k) => changes(from[k], to[k], path ? `${path}.${k}` : k));
  }
  return canonical(from) === canonical(to) ? [] : [{ path, from, to }];
}
