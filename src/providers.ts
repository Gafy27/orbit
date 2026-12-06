import { z } from 'zod';
import { ADAPTERS, type Adapter } from './adapters/index.ts';
import { OrbitError } from './error.ts';
import type { ProviderAdapter } from './oauth.ts';
import { envName } from './schema.ts';

// P6.6 D9, P9.1 D3. The config's integration block, and the lookup of an OAuth provider. A provider is the adapter that
// names one, and its kind is that adapter's name (D6). Lookups are read when used, never at load: the adapter graph can
// load this module while the registry is still being built.
export * from './oauth.ts';

const adapters = (): readonly Adapter[] => ADAPTERS;
export const providerKinds = (): string[] => adapters().flatMap((a) => (a.provider === undefined ? [] : [a.name]));
export const findProvider = (kind: string): ProviderAdapter | undefined => adapters().find((a) => a.name === kind)?.provider;
export function providerOf(kind: string): ProviderAdapter {
  const provider = findProvider(kind);
  if (provider === undefined) throw new OrbitError('config', `no OAuth provider named '${kind}'`);
  return provider;
}
// The kinds the config may name. Lazy, so a schema built at load does not read the registry.
export const providerKind = z.lazy(() => z.enum(providerKinds() as [string, ...string[]]));

// ---- the config block: names of environment variables, never values (P6.7 D2) --------------------------------------

export const integrationSchema = z
  .strictObject({
    provider: providerKind,
    client_id_env: envName,
    client_secret_env: envName.optional(), // a desktop-app client may have none (RFC 8252 section 8.5)
    scopes: z.array(z.string().min(1)).default([]),
    // P6.9 D1: who the consent screen is shown to. A public integration may ask only for scopes its provider does not
    // restrict (L1), so the public service never needs a security assessment.
    audience: z.enum(['personal', 'public']).default('personal'),
    // P6.9 D5: the Picker's developer key is named, never held. The app id is the provider's own (P9.1 D3).
    picker: z.strictObject({ api_key_env: envName, app_id: z.string().min(1) }).optional(),
  })
  .superRefine((c, ctx) => {
    const p = findProvider(c.provider);
    if (p === undefined) return; // the provider kind is checked above
    const issue = (message: string, path: string[]) => ctx.addIssue({ code: 'custom', message, path });
    const restricted = c.scopes.filter((s) => !p.publicScopes.includes(s));
    if (c.audience === 'public' && restricted.length > 0) {
      issue(`a public ${c.provider} integration may not ask for: ${restricted.join(' ')}`, ['scopes']);
    }
    for (const f of p.check?.(c) ?? []) issue(f.message, [f.path]);
    if (c.picker !== undefined) {
      if (p.picker === undefined) issue(`${c.provider} has no picker`, ['picker']);
      else {
        const app = p.picker.appId.safeParse(c.picker.app_id);
        if (!app.success) issue(app.error.issues[0]?.message ?? 'not a valid app id', ['picker', 'app_id']);
      }
    }
  });
export type Integration = z.output<typeof integrationSchema>;
