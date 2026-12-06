import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Env } from './config.ts';
import { OrbitError, safeJson } from './error.ts';
import { integrationName } from './oauth.ts';
import { providerKind } from './providers.ts';

// P6.7 D10 (one operator) with D5, D7, D8. Each account is one sealed JSON file under <state>/accounts/, written atomically.
// A save is compare-and-set on the version; a lease with an expiry keeps two processes from refreshing one account at once.
// Postgres (D6) is not here: B-14 is open. Only grant.ts, the token provider, may call `load`, the one call that returns tokens.

const DEAD_REASONS = ['refused', 'revoked_by_user', 'revoked_by_provider_event', 'scope_missing'] as const;

// P6.9 D2: the provider file ids a person picked for an account. Bounded, because a job reads each one on every run.
export const MAX_SELECTION = 500;
export const selection = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'a provider file id')).max(MAX_SELECTION);

// The record as stored. Strict: a field the spec does not name is refused, never written.
const Stored = z
  .strictObject({
    integration: integrationName,
    provider: z.lazy(() => providerKind),
    owner: z.string().min(1).optional(), // P6.8: the host's id for its user; absent for a `local:` account
    subject: z.strictObject({ id: z.string().min(1), label: z.string() }),
    scopes: z.array(z.string().min(1)),
    selection: selection.optional(), // absent: nothing picked, or a provider with no picking
    refresh_token: z.string().min(1),
    access: z.strictObject({ token: z.string().min(1), expires_at: z.number() }).optional(),
    status: z.enum(['active', 'dead', 'disabled']),
    reason: z.enum([...DEAD_REASONS, 'paused']).optional(),
    connected_at: z.number(),
    refreshed_at: z.number(),
    version: z.number().int().nonnegative(),
  })
  .superRefine((r, ctx) => {
    const fits =
      r.status === 'active' ? r.reason === undefined : r.status === 'disabled' ? r.reason === 'paused' : (DEAD_REASONS as readonly string[]).includes(r.reason ?? '');
    if (!fits) ctx.addIssue({ code: 'custom', message: `the reason does not fit status ${r.status}`, path: ['reason'] });
  });

export type Fields = Omit<z.output<typeof Stored>, 'version'>;
export type Account = z.output<typeof Stored> & { id: string };
export type AccountView = Pick<Account, 'id' | 'integration' | 'status' | 'reason' | 'refreshed_at'>;
// What the connect API may return (P6.8 D2): no token. The version is kept for the compare-and-set of a reconnect.
export type Public = Omit<Account, 'refresh_token' | 'access'>;
export type Written = { ok: boolean; version: number };
export type Selected = { ok: true; selection: string[] } | { ok: false; reason: 'missing' | 'full' };

export interface Vault {
  // The stored account, tokens included. Only the token provider calls this (P6.7 L1).
  load(id: string): Account | undefined;
  // What a caller outside the token provider may see: no token, no subject (P6.6 D7, P6.7 G5).
  view(id: string): AccountView | undefined;
  list(): AccountView[];
  // The same accounts as `Public`, for the connect API (P6.8 D2). The subject label is personal data: it never reaches a log.
  read(id: string): Public | undefined;
  readAll(): Public[];
  // The account of this owner, integration and provider subject, if one exists (P6.8 D3).
  find(integration: string, owner: string, subjectId: string): string | undefined;
  // Stores `fields` as the next version only if the stored version is `expected` (0: no account yet). Otherwise nothing changes.
  write(id: string, expected: number, fields: Fields): Written;
  // Adds file ids to the account's selection, never removes one, and keeps every other field. The one write that needs no token.
  select(id: string, ids: string[]): Selected;
  // The refresh lease: a holder id if it was free, else undefined. It expires, so a crashed holder does not block forever.
  lease(id: string, ttlMs: number): string | undefined;
  renew(id: string, holder: string, ttlMs: number): boolean;
  release(id: string, holder: string): void;
  // Account files other users can read or write (P6.7 D10): the names, never the contents.
  insecureFiles(): string[];
}

// ---- keys (D7): ORBIT_TOKEN_KEYS is a JSON array of {"kid", "key"}; the first entry encrypts, every entry decrypts ---------

const KEYS_ENV = 'ORBIT_TOKEN_KEYS';
const KeyEntry = z.strictObject({
  kid: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, 'a key id is 1 to 32 letters, digits, "_" or "-"'),
  key: z
    .base64()
    .transform((b) => Buffer.from(b, 'base64'))
    .refine((b) => b.length === 32, 'a key is 32 random bytes in base64 (openssl rand -base64 32)'),
});
export type Key = z.output<typeof KeyEntry>;
const Ring = z
  .string()
  .transform((s) => safeJson(s))
  .pipe(z.array(KeyEntry).min(1).refine((ks) => new Set(ks.map((k) => k.kid)).size === ks.length, 'each key id is used once'));

// The ring is read on first use: a state dir with no accounts needs no key. Errors name the variable, never a value.
export function ringFrom(env: Env): { active: Key; all: Key[] } {
  const raw = env[KEYS_ENV];
  if (raw === undefined || raw === '') throw new OrbitError('config', `${KEYS_ENV} is not set; create a key with: openssl rand -base64 32`);
  const parsed = Ring.safeParse(raw);
  if (!parsed.success) throw new OrbitError('config', `${KEYS_ENV} is invalid (a JSON array of {"kid", "key"}):\n${z.prettifyError(parsed.error)}`);
  const [active] = parsed.data;
  if (active === undefined) throw new OrbitError('config', `${KEYS_ENV} holds no key`);
  return { active, all: parsed.data };
}

// ---- boxes (D7, L3; P8.4 D2): AES-256-GCM, a fresh nonce per seal. The associated data binds a box to its place: an account's
// id and integration, a secret's tenant and name. A box moved to another place does not open. Secrets use these too.

export const Box = z.strictObject({
  kid: KeyEntry.shape.kid,
  iv: z.base64(),
  tag: z.base64(),
  data: z.base64(),
});
export type Box = z.output<typeof Box>;

export function sealBox(key: Key, aad: Buffer, text: string): Box {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.key, iv).setAAD(aad);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return { kid: key.kid, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

// The plaintext. `what` names the thing in an error; a value never appears in one.
export function openBox(ring: Key[], aad: Buffer, box: Box, what: string): string {
  const key = ring.find((k) => k.kid === box.kid);
  if (key === undefined) throw new OrbitError('config', `${what} was sealed with key '${box.kid}', which ${KEYS_ENV} does not hold`);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, Buffer.from(box.iv, 'base64'))
      .setAAD(aad)
      .setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new OrbitError('config', `${KEYS_ENV} does not open ${what}: wrong key, or the data was changed`);
  }
}

// An account file is a box plus its version marker and integration, which are the account's associated data.
const Envelope = Box.extend({ v: z.literal(1), integration: integrationName });
const aad = (id: string, integration: string) => Buffer.from(JSON.stringify([id, integration]));

function seal(key: Key, id: string, rec: z.output<typeof Stored>): string {
  return JSON.stringify({ v: 1, integration: rec.integration, ...sealBox(key, aad(id, rec.integration), JSON.stringify(rec)) });
}

function open(ring: Key[], id: string, text: string, file: string): Account {
  const env = Envelope.safeParse(safeJson(text));
  if (!env.success) throw new OrbitError('state', `${file} is not an account file Orbit wrote`);
  const { v: _v, integration, ...box } = env.data;
  const rec = Stored.safeParse(safeJson(openBox(ring, aad(id, integration), box, file)));
  if (!rec.success || rec.data.integration !== integration) throw new OrbitError('state', `${file} holds no valid account`);
  return { id, ...rec.data };
}

// ---- files: atomic writes, a short lock for each read-compare-write, and the lease -----------------------------------------

const LOCK_WAIT_MS = 5_000; // a lock is held for one read and one write: milliseconds
const LOCK_STALE_MS = 10_000; // a lock older than this was left by a crashed process
const LeaseFile = z.strictObject({ holder: z.string().min(1), expires_at: z.number() });

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const ioError = (what: string, e: unknown) => new OrbitError('state', `cannot ${what}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Temp file with mode 600, fsync, rename (P1.3 D1): a crash leaves the old file or the new one, never a mix.
function writeAtomic(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw ioError(`write ${file}`, e);
  }
}

// Exclusive create of `${target}.lock` while `work` runs. A lock older than LOCK_STALE_MS is taken over.
function withLock<T>(target: string, work: () => T): T {
  const lock = `${target}.lock`;
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if (code(e) !== 'EEXIST') throw ioError(`lock ${lock}`, e);
      if (isStale(lock)) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > giveUp) throw new OrbitError('state', `${target} is locked by another process (${lock}); if none is running, delete the lock file`);
      sleepSync(10 + Math.random() * 20);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

const isStale = (lock: string): boolean => {
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
};

export function openVault(stateDir: string, env: Env): Vault {
  const dir = join(stateDir, 'accounts');
  const fileOf = (id: string) => join(dir, `${encodeURIComponent(id)}.json`);
  const leaseOf = (id: string) => join(dir, `${encodeURIComponent(id)}.lease`);
  let keys: { active: Key; all: Key[] } | undefined;
  const ring = () => (keys ??= ringFrom(env));

  const ensureDir = () => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw ioError(`create ${dir}`, e);
    }
  };
  const names = (): string[] => {
    try {
      return readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (e) {
      if (code(e) === 'ENOENT') return [];
      throw ioError(`list ${dir}`, e);
    }
  };

  // `undefined` when no file exists. A file that does not open is a state or config error, never a missing account.
  const loadAt = (file: string, id: string): Account | undefined => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      if (code(e) === 'ENOENT') return undefined;
      throw ioError(`read ${file}`, e);
    }
    return open(ring().all, id, text, file);
  };
  const load = (id: string) => loadAt(fileOf(id), id);

  const readLease = (id: string) => {
    try {
      const parsed = LeaseFile.safeParse(safeJson(readFileSync(leaseOf(id), 'utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined; // no lease file, or one that does not parse: nobody holds it
    }
  };
  const writeLease = (id: string, holder: string, ttlMs: number) =>
    writeAtomic(leaseOf(id), JSON.stringify({ holder, expires_at: Date.now() + ttlMs }));

  const viewOf = (a: Account): AccountView => ({
    id: a.id,
    integration: a.integration,
    status: a.status,
    reason: a.reason,
    refreshed_at: a.refreshed_at,
  });
  const publicOf = ({ refresh_token: _r, access: _a, ...rest }: Account): Public => rest;
  // Every stored account, opened. A file that does not open is an error, as in `load`.
  const all = (): Account[] =>
    names().flatMap((n) => {
      const a = loadAt(join(dir, n), decodeURIComponent(n.slice(0, -'.json'.length)));
      return a === undefined ? [] : [a];
    });

  return {
    load,

    view(id) {
      const a = load(id);
      return a === undefined ? undefined : viewOf(a);
    },

    list() {
      return all().map(viewOf);
    },

    read(id) {
      const a = load(id);
      return a === undefined ? undefined : publicOf(a);
    },

    readAll() {
      return all().map(publicOf);
    },

    find(integration, owner, subjectId) {
      return all().find((a) => a.integration === integration && a.owner === owner && a.subject.id === subjectId)?.id;
    },

    write(id, expected, fields) {
      const checked = Stored.safeParse({ ...fields, version: expected + 1 });
      if (!checked.success) throw new OrbitError('internal', `account ${id} is not a valid record:\n${z.prettifyError(checked.error)}`);
      ensureDir();
      const file = fileOf(id);
      return withLock(file, () => {
        const version = loadAt(file, id)?.version ?? 0;
        if (version !== expected) return { ok: false, version };
        writeAtomic(file, seal(ring().active, id, checked.data));
        return { ok: true, version: checked.data.version };
      });
    },

    select(id, ids) {
      ensureDir();
      const file = fileOf(id);
      return withLock(file, () => {
        const cur = loadAt(file, id);
        if (cur === undefined) return { ok: false, reason: 'missing' };
        const merged = selection.safeParse([...new Set([...(cur.selection ?? []), ...ids])]);
        if (!merged.success) return { ok: false, reason: 'full' };
        const { id: _id, ...rec } = cur;
        writeAtomic(file, seal(ring().active, id, { ...rec, selection: merged.data, version: cur.version + 1 }));
        return { ok: true, selection: merged.data };
      });
    },

    lease(id, ttlMs) {
      ensureDir();
      return withLock(fileOf(id), () => {
        const cur = readLease(id);
        if (cur !== undefined && cur.expires_at > Date.now()) return undefined;
        const holder = randomUUID();
        writeLease(id, holder, ttlMs);
        return holder;
      });
    },

    renew(id, holder, ttlMs) {
      return withLock(fileOf(id), () => {
        if (readLease(id)?.holder !== holder) return false;
        writeLease(id, holder, ttlMs);
        return true;
      });
    },

    release(id, holder) {
      withLock(fileOf(id), () => {
        if (readLease(id)?.holder === holder) rmSync(leaseOf(id), { force: true });
      });
    },

    insecureFiles() {
      return names().filter((n) => (statSync(join(dir, n)).mode & 0o077) !== 0);
    },
  };
}
