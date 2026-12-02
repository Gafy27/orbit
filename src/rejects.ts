import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { OrbitError } from './error.ts';

// P3.1 D3. One JSON line per rejected row. `.strict()` makes a row body impossible to write by accident.
export const rejectLine = z.strictObject({
  source_ref: z.string().min(1),
  reason: z.string().min(1),
  code: z.string().optional(), // the destination's own code for a refusal, if it gave one
  hint: z.string().optional(),
});
export type Reject = z.infer<typeof rejectLine>;

export interface RejectLog {
  path: string;
  append(rejected: Reject[]): void;
}

// `<state_dir>/rejects/<job>/<run_id>.jsonl`. The file appears with the first rejected row, so a clean run leaves none.
export function rejectLog(stateDir: string, job: string, runId: string): RejectLog {
  const dir = join(stateDir, 'rejects', job);
  const path = join(dir, `${runId}.jsonl`);
  return {
    path,
    append(rejected) {
      if (rejected.length === 0) return;
      const lines = rejected.map((r) => `${JSON.stringify(rejectLine.parse(r))}\n`).join('');
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(path, lines);
      } catch (e) {
        throw new OrbitError('state', `cannot write ${path}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    },
  };
}
