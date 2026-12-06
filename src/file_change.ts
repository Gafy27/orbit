import { z } from 'zod';

// P6.1 D3, P7.1 D1: a file batch carries changes to files, never rows. Bytes stay on disk (`local_path`). `path` is the
// file's path under the source's root, folders joined by "/", with any "/" inside a name already escaped by the source.
// `moved` marks a removal that is only the old half of a rename or move: the file still exists, so a sink always drops it.
// A leaf module: adapters import these schemas, so they must not reach back through source.ts (P9.1 D2, load order).
export const fileChange = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('put'), path: z.string().min(1), local_path: z.string().min(1) }),
  z.strictObject({ op: z.literal('remove'), path: z.string().min(1), moved: z.boolean().default(false) }),
]);
export type FileChange = z.output<typeof fileChange>;

// A file change the sink is about to apply, with where it came from (`source_ref`, as for Item).
export const fileItem = z.strictObject({ change: fileChange, source_ref: z.string().min(1) });
export type FileItem = z.output<typeof fileItem>;
