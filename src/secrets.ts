import { z } from 'zod';
import { OrbitError, safeJson } from './error.ts';
import { identifier } from './service_schema.ts';
import { Box, type Key, openBox, sealBox } from './vault.ts';

// P8.4. A stored secret is one sealed box (vault.ts) in secrets.blob. Its associated data is the tenant and the name, so a value
// moved to another row or tenant does not open (D2). Nothing here returns a value to a caller: only a run's resolver opens one (D3).

const aad = (tenant: string, name: string) => Buffer.from(JSON.stringify([tenant, name]));

export function sealSecret(key: Key, tenant: string, name: string, value: string): Buffer {
  return Buffer.from(JSON.stringify(sealBox(key, aad(tenant, name), value)));
}

export function openSecret(keys: Key[], tenant: string, name: string, blob: Buffer): string {
  const box = Box.safeParse(safeJson(blob.toString('utf8')));
  if (!box.success) throw new OrbitError('state', `secret '${name}' is not a sealed value`);
  return openBox(keys, aad(tenant, name), box.data, `secret '${name}'`);
}

// ---- the reference (P8.4 D1): a secret-bearing field takes { secret: NAME } where a file-mode job takes an `_env` name.
// A run lowers each reference to an environment name the connector already reads, and fills it in memory (D4). So a connector
// keeps reading `*_env` and never learns that a value is stored.

export const SECRET_ENV_PREFIX = 'ORBIT_SECRET_';
const secretRef = z.strictObject({ secret: identifier });

export interface SecretRef {
  env: string; // the environment name the connector reads
  secret: string; // the stored secret it names
}

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// Every reference in a spec, at any depth, becomes `<field>_env` with a name for the run. The names are numbered from the `refs`
// given, so one run numbers its secrets once across every connection it opens (two connections never share a name). A check or
// an apply passes a fresh list: its names are only placeholders, and the shape of the spec is what it checks.
export function lowerSecrets(spec: Record<string, unknown>, refs: SecretRef[] = []): Record<string, unknown> {
  const walk = (value: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [field, v] of Object.entries(value)) {
      const ref = secretRef.safeParse(v);
      if (ref.success) {
        const key = `${field}_env`;
        if (Object.hasOwn(value, key)) throw new OrbitError('config', `${field} and ${key} are both set; keep one`);
        const env = `${SECRET_ENV_PREFIX}${refs.length + 1}`;
        refs.push({ env, secret: ref.data.secret });
        out[key] = env;
      } else {
        out[field] = isPlain(v) ? walk(v) : v;
      }
    }
    return out;
  };
  return walk(spec);
}
