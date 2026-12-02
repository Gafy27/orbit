import { z } from 'zod';

// P7.2 (catalog and sync modes). The vocabulary a source and a destination speak, and the rules that match a job's
// configured catalog to both. Every closed list is a zod enum: the types, the defaults and the messages read from it,
// so no list is written twice. Nothing here names a product.

// D2: a collection holds records or files, never both.
export const nature = z.enum(['records', 'files']);
// D2: the source sync modes, Airbyte's two.
export const sourceSyncMode = z.enum(['full_refresh', 'incremental']);
// D3: the destination sync modes, Airbyte's three, and only those.
export const destinationSyncMode = z.enum(['append', 'append_dedup', 'overwrite']);

export type Nature = z.infer<typeof nature>;
export type SourceSyncMode = z.infer<typeof sourceSyncMode>;
export type DestinationSyncMode = z.infer<typeof destinationSyncMode>;

const identifier = z.string().min(1);
const columns = z.array(identifier).min(1);

// D1, D2: one collection a source offers. An empty `sync_modes` means full_refresh, as in Airbyte.
export const sourceCollection = z.strictObject({
  name: identifier,
  nature: nature.default('records'),
  sync_modes: z
    .array(sourceSyncMode)
    .default([])
    .transform((modes): SourceSyncMode[] => (modes.length ? modes : ['full_refresh'])),
  source_defined_cursor: z.boolean().default(false), // the source tracks what is new; a configured cursor is then ignored
  default_cursor_field: identifier.optional(),
  default_primary_key: columns.optional(),
});
export type SourceCollection = z.output<typeof sourceCollection>;

// D3: what a destination accepts, and the sync modes it offers for the target. No modes means nothing can be written.
export const destinationDeclaration = z.strictObject({
  accepts: z.array(nature).min(1),
  sync_modes: z.array(destinationSyncMode),
});
export type DestinationDeclaration = z.output<typeof destinationDeclaration>;

// D4: one entry of the job's configured catalog, as the job file spells it. Omitted modes are resolved from the source
// and the destination (see resolveCatalog). `target` is the destination's own concern and is checked by its connector.
export const configuredCollection = z.strictObject({
  name: identifier,
  source_sync_mode: sourceSyncMode.optional(),
  cursor: identifier.optional(),
  destination_sync_mode: destinationSyncMode.optional(),
  primary_key: columns.optional(),
  // P7.2 D4, P7.3: the destination's own target for this collection: a Cosmos table, a Rift path prefix. The connector
  // reads it; the core passes it through. Absent, the job's target is used.
  target: identifier.optional(),
});
export type ConfiguredCollection = z.output<typeof configuredCollection>;

// What a collection runs as, once the defaults and the rules are applied.
export interface ResolvedCollection {
  name: string;
  source_sync_mode: SourceSyncMode;
  destination_sync_mode: DestinationSyncMode;
  cursor?: string; // the field incremental reads by; absent when the source defines its own cursor or runs full refresh
  source_defined_cursor: boolean;
  primary_key?: string[]; // only for append_dedup
}

export interface Resolution {
  problems: string[]; // the job cannot run as configured: a configuration error (exit 2)
  warnings: string[]; // legal, but the operator should know
  collections: ResolvedCollection[];
}

const list = (items: readonly string[]): string => items.join(', ');

// The cursor a source reads by: its own, when it defines one; else the job's, else the default. Undefined when none.
type Cursor = { cursor?: string; source_defined_cursor: boolean };
const cursorOf = (entry: ConfiguredCollection, source: SourceCollection): Cursor | undefined => {
  if (source.source_defined_cursor) return { source_defined_cursor: true };
  const cursor = entry.cursor ?? source.default_cursor_field;
  return cursor === undefined ? undefined : { cursor, source_defined_cursor: false };
};

// Resolves one configured entry against its source collection. Problems and warnings are pushed to the given lists.
// Returns the resolved collection, or undefined when a problem stops it from resolving.
function resolveOne(
  entry: ConfiguredCollection,
  source: SourceCollection,
  dest: DestinationDeclaration,
  problems: string[],
  warnings: string[],
): ResolvedCollection | undefined {
  const { name } = entry;
  const before = problems.length;

  if (!dest.accepts.includes(source.nature)) {
    problems.push(`'${name}' is ${source.nature}; the destination accepts ${list(dest.accepts)}`);
  }

  // Destination sync mode: the job's, else the first mode the destination offers, in the enum's order.
  const destinationMode = entry.destination_sync_mode ?? destinationSyncMode.options.find((m) => dest.sync_modes.includes(m));
  if (destinationMode === undefined) {
    problems.push(`'${name}': the destination offers no sync mode for this target`);
  } else if (!dest.sync_modes.includes(destinationMode)) {
    problems.push(`'${name}' asks for ${destinationMode}; the destination offers ${list(dest.sync_modes)}`);
  }

  // Source sync mode: the job's, else incremental when a cursor resolves, else the source's first mode.
  const sourceMode: SourceSyncMode | undefined =
    entry.source_sync_mode ??
    (source.sync_modes.includes('incremental') && cursorOf(entry, source) ? 'incremental' : source.sync_modes[0]);
  const sourceModeOk = sourceMode !== undefined && source.sync_modes.includes(sourceMode);
  if (!sourceModeOk) problems.push(`'${name}' asks for ${sourceMode ?? 'no mode'}; the source supports ${list(source.sync_modes)}`);

  // D2, D4: incremental reads by a cursor. A configured cursor is ignored when the source defines its own, and is
  // ignored for full refresh. Incremental with no cursor at all is a configuration error.
  let cursor: Cursor = { source_defined_cursor: false };
  if (sourceMode === 'incremental' && sourceModeOk) {
    const found = cursorOf(entry, source);
    if (found === undefined) problems.push(`'${name}' is incremental and needs a cursor: set cursor, or the source has no default`);
    else {
      cursor = found;
      if (found.source_defined_cursor && entry.cursor !== undefined) warnings.push(`'${name}': cursor is ignored, the source defines its own`);
    }
  } else if (entry.cursor !== undefined) {
    warnings.push(`'${name}': cursor is ignored for full_refresh`);
  }

  // D4: the primary key, required for append_dedup and ignored otherwise.
  const primary_key = entry.primary_key ?? source.default_primary_key;
  if (destinationMode === 'append_dedup') {
    if (primary_key === undefined) problems.push(`'${name}' is append_dedup and needs a primary key`);
  } else if (entry.primary_key !== undefined) {
    warnings.push(`'${name}': primary_key is ignored unless the destination sync mode is append_dedup`);
  }

  // D5: incremental with append can duplicate under at-least-once delivery. Say so; do not refuse it.
  if (sourceMode === 'incremental' && destinationMode === 'append') {
    warnings.push(`'${name}': incremental with append can duplicate rows on a retried run; append_dedup is the safe pair`);
  }

  if (problems.length > before || sourceMode === undefined || destinationMode === undefined) return undefined;
  return {
    name,
    source_sync_mode: sourceMode,
    destination_sync_mode: destinationMode,
    ...cursor,
    ...(destinationMode === 'append_dedup' && primary_key !== undefined && { primary_key }),
  };
}

// D1, D4, D5: the whole check of a job's catalog. With no configured collections, the job runs the source's first
// collection with every mode resolved from the defaults. Problems and warnings come back; nothing is sent or saved.
export function resolveCatalog(
  configured: ConfiguredCollection[] | undefined,
  catalog: SourceCollection[],
  dest: DestinationDeclaration,
): Resolution {
  const problems: string[] = [];
  const warnings: string[] = [];
  const first = catalog[0];
  if (first === undefined) return { problems: ['the source offers no collections'], warnings, collections: [] };

  const entries = configured?.length ? configured : [{ name: first.name }];
  const offered = new Map(catalog.map((c) => [c.name, c]));
  const seen = new Set<string>();
  const collections: ResolvedCollection[] = [];
  for (const entry of entries) {
    const source = offered.get(entry.name);
    if (source === undefined) {
      problems.push(`'${entry.name}' is not in the source's catalog (offers: ${list([...offered.keys()])})`);
      continue;
    }
    if (seen.has(entry.name)) {
      problems.push(`'${entry.name}' is listed twice`);
      continue;
    }
    seen.add(entry.name);
    const resolved = resolveOne(entry, source, dest, problems, warnings);
    if (resolved) collections.push(resolved);
  }
  return { problems, warnings, collections };
}
