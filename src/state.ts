import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Job } from './config.ts';
import { OrbitError, safeJson } from './error.ts';
import type { Json } from './source.ts';

// The job name that the serve process lock takes: `<state_dir>/serve.lock` (P5.1 D3). No job may use it. It lives here,
// with the lock, so the config can import it without a cycle through the connectors.
export const SERVE_NAME = 'serve';

// On-disk shapes (P1.3 D1, D3). A state file that does not match is corrupt; a lock that does not match counts as held.
const stateFile = z.object({ cursor: z.json(), updated_at: z.string() });
const lockFile = z.object({ pid: z.number().int().positive(), host: z.string().min(1), started_at: z.string() });

// `<dir>/<job>.json` holds the cursor; `<dir>/<job>.lock` exists while a run is active.
const suffix = { state: '.json', lock: '.lock' } as const;
const pathOf = (dir: string, job: string, kind: keyof typeof suffix) => join(dir, `${job}${suffix[kind]}`);

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const fail = (what: string, e: unknown) =>
  new OrbitError('state', `${what}: ${e instanceof Error ? e.message : e}`, { cause: e });
const busy = (what: string, path: string) => new OrbitError('locked', `${what} is already running (${path})`);

// Runs a filesystem step and turns any error into a state error that says what was being done.
const io = <T>(what: string, op: () => T): T => {
  try {
    return op();
  } catch (e) {
    throw fail(what, e);
  }
};

// A stored cursor must fit the job's current config. Anything else is a state error (P1.3).
export function storedCursor<T extends z.ZodType>(schema: T, job: Job, after: Json): z.output<T> {
  const parsed = schema.safeParse(after);
  if (!parsed.success) {
    throw new OrbitError('state', `stored cursor does not fit job '${job.name}'; if the config changed, run 'orbit reset ${job.name} --yes'`);
  }
  return parsed.data;
}

export function loadCursor(dir: string, job: string): Json | null {
  const file = pathOf(dir, job, 'state');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (code(e) === 'ENOENT') return null;
    throw fail(`cannot read ${file}`, e);
  }
  const parsed = stateFile.safeParse(safeJson(text));
  if (!parsed.success) throw new OrbitError('state', `corrupt state file ${file}; delete it or run 'orbit reset ${job} --yes'`);
  return parsed.data.cursor;
}

// Temp file, fsync, rename (P1.3 D1): a crash leaves the old state or the new one, never a mix.
export function saveCursor(dir: string, job: string, cursor: Json): void {
  const file = pathOf(dir, job, 'state');
  const tmp = `${file}.${process.pid}.tmp`;
  const body = JSON.stringify({ cursor, updated_at: new Date().toISOString() });
  io(`cannot write ${file}`, () => {
    try {
      const fd = openSync(tmp, 'w');
      try {
        writeFileSync(fd, body);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  });
}

export function resetState(dir: string, job: string): void {
  io(`cannot delete state for ${job}`, () => rmSync(pathOf(dir, job, 'state'), { force: true }));
}

// Locks this process holds right now. A lock that names our own pid but is not in this set was left by an earlier
// process: a container that restarts after a crash runs as pid 1 again under the same host name (P1.3 D3).
const heldHere = new Set<string>();

// Stale when it names a dead pid on this host, or our own pid with no live hold here. Unreadable, malformed or
// another host's lock counts as held.
function isStale(path: string): boolean {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // gone already: the next exclusive create decides
  }
  const lock = lockFile.safeParse(safeJson(text));
  if (!lock.success || lock.data.host !== hostname()) return false;
  if (lock.data.pid === process.pid) return !heldHere.has(path);
  try {
    process.kill(lock.data.pid, 0);
    return false;
  } catch (e) {
    return code(e) === 'ESRCH';
  }
}

// One lockfile, created exclusively (P1.3 D3). `what` names the holder in the busy error. Returns the release function.
function acquireLock(path: string, what: string): () => void {
  const body = JSON.stringify({ pid: process.pid, host: hostname(), started_at: new Date().toISOString() });
  const create = (): boolean => {
    try {
      writeFileSync(path, body, { flag: 'wx' });
      return true;
    } catch (e) {
      if (code(e) === 'EEXIST') return false;
      throw fail(`cannot lock ${path}`, e);
    }
  };

  if (!create()) {
    if (!isStale(path)) throw busy(what, path);
    io(`cannot remove stale lock ${path}`, () => rmSync(path, { force: true }));
    if (!create()) throw busy(what, path);
  }

  heldHere.add(path);
  const release = () => {
    process.off('exit', release);
    heldHere.delete(path);
    rmSync(path, { force: true });
  };
  process.on('exit', release); // a crash or signal exit still frees the lock
  return release;
}

// The serve process holds one lock for its whole life (P5.1 D3). Returns the release function.
export function acquireServeLock(dir: string): () => void {
  io(`cannot create ${dir}`, () => mkdirSync(dir, { recursive: true }));
  return acquireLock(pathOf(dir, SERVE_NAME, 'lock'), 'orbit serve');
}

// Runs `work` while holding the job's lock. The lock is released however `work` ends.
export async function withLock<T>(dir: string, job: string, work: () => T | Promise<T>): Promise<T> {
  io(`cannot create ${dir}`, () => mkdirSync(dir, { recursive: true }));
  const release = acquireLock(pathOf(dir, job, 'lock'), `job '${job}'`);
  try {
    return await work();
  } finally {
    release();
  }
}
