import { existsSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { OrbitError } from './error.ts';

// P8.3 D1. Where the operator's API is, and the key that reaches it. The file is mode 600. ORBIT_API_KEY overrides its key.

export const target = z.object({ url: z.url({ protocol: /^https?$/ }), key: z.string().min(1) });
export type Target = z.output<typeof target>;
type Env = Record<string, string | undefined>;

const TIMEOUT_MS = 30_000;

// ~/.config/orbit/credentials, or under XDG_CONFIG_HOME. Undefined when there is neither a home nor that variable.
export function credentialsFile(env: Env): string | undefined {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, '.config') : undefined);
  return base ? join(base, 'orbit', 'credentials') : undefined;
}

function readCredentials(file: string | undefined): Target | undefined {
  if (file === undefined || !existsSync(file)) return undefined;
  const parsed = target.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new OrbitError('config', `${file} is not a login file: run orbit login --url URL again`);
  return parsed.data;
}

export function writeCredentials(file: string, t: Target): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(t, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // writeFile keeps the mode of a file that already exists, so set it again
}

// The target the API commands use, or undefined for file mode. The URL is ORBIT_API_URL or the file's; the key is ORBIT_API_KEY or the file's.
export function resolveTarget(env: Env, file: string | undefined): Target | undefined {
  const stored = readCredentials(file);
  const key = env.ORBIT_API_KEY || stored?.key;
  if (!key) return undefined;
  const url = env.ORBIT_API_URL || stored?.url;
  if (!url) throw new OrbitError('config', 'no API URL: run orbit login --url URL, or set ORBIT_API_URL');
  const parsed = target.safeParse({ url, key });
  if (!parsed.success) throw new OrbitError('config', `invalid API target:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const errorReply = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

// One request. A 422 is the operator's input (exit 2). A 401 or 403 names the key. Anything else is the server's (exit 1).
export async function call(
  t: Target,
  fetchFn: typeof fetch,
  method: string,
  path: string,
  opts: { query?: Record<string, string | number | boolean>; body?: unknown } = {},
): Promise<unknown> {
  const url = new URL(t.url.replace(/\/$/, '') + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
  let res: Response;
  try {
    res = await fetchFn(url, {
      method,
      headers: { authorization: `Bearer ${t.key}`, ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new OrbitError('internal', `cannot reach the API at ${t.url}: ${(e as Error).message}`, { cause: e });
  }
  const data: unknown = await res.json().catch(() => undefined);
  if (res.ok) return data;
  const message = errorReply.safeParse(data).data?.error.message ?? `the API answered ${res.status}`;
  if (res.status === 401 || res.status === 403) throw new OrbitError('config', `${message} (check the key: orbit login, or ORBIT_API_KEY)`);
  if (res.status === 422) throw new OrbitError('config', message);
  throw new OrbitError('internal', message);
}
