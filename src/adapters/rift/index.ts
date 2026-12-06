import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import type { Env } from '../../config.ts';
import { destinationSyncMode, nature, type DestinationDeclaration } from '../../contract.ts';
import type { Destination, DestinationConnector, DestinationOpts, Sent, SendOpts, Table } from '../../destination.ts';
import { OrbitError, safeJson } from '../../error.ts';
import { DONE, httpClient, type Refusal, type Reply, type Step } from '../../http.ts';
import { envName, name, secureUrl } from '../../schema.ts';
import { fileItem, type FileItem } from '../../file_change.ts';
import type { Payload } from '../../source.ts';

// The Rift connector (P6.4, P7.3 D3). A sink for file batches: it writes each file to the configured branch and
// acknowledges a batch by a commit that carries the cursor. The branch rules, the path rules, the key and the wire calls
// are all here; the core sees only the Destination seam. Rift's routes are as P6.4 D1 records them; see the note on
// `openRift` before the first live run.

// ---- fixed facts (Rift's own limits, not settings) ----------------------------

// A put of up to 1 MiB goes in one call (Rift transfer limits, P6.4 D4). A larger file needs the three-step upload,
// which this connector does not send yet: such a file is rejected and named, never sent.
// P9.1 D4. Rift's product facts, read from this one schema; the defaults are the values Rift takes.
const limits = z
  .strictObject({
    inline_limit: z.number().int().positive().default(1_048_576), // the most a file call carries inline
    commit_message_max: z.number().int().positive().default(2_000), // a commit message is 1 to 2,000 characters (P6.4 D5)
    session_renew_ms: z.number().int().positive().default(60_000), // the session token is renewed this long before it expires
    session_attempts: z.number().int().positive().default(2), // a session is tried this many times; a refused one is renewed once
  })
  .parse({});
// A branch segment: letters, digits and single hyphens. No dots, no "--", no leading or trailing hyphen (P6.4 D2).
const SEGMENT = '[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*';
// Statuses a refused call maps to a failure class (P6.4 D8): a refused key is `auth`, a key without the role is `forbidden`.
const CLASS_OF_STATUS: Readonly<Record<number, string>> = { 401: 'auth', 403: 'forbidden' };

// ---- settings ------------------------------------------------------------------

// Any branch name made of segments joined by "/", e.g. `main`, `dev` or `agent/orbit/topic`. The owner relaxed the
// agent/ namespace rule (P6.4 D2): the segment rules above still apply to every part.
const branch = z
  .string()
  .regex(new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`), 'a branch: parts joined by "/", each with letters, digits and single hyphens (P6.4 D2)');

// Folders joined by "/". Each folder is made safe as a file name is. "." and ".." are refused, not rewritten.
export const pathPrefix = z
  .string()
  .refine((p) => p.split('/').filter(Boolean).every((s) => s !== '.' && s !== '..'), 'no "." or ".." folders')
  .transform((p) => p.split('/').filter(Boolean).map(safeSegment));

export const riftSettings = z
  .strictObject({
    type: z.literal('rift'),
    base_url: secureUrl,
    space: name,
    branch,
    path_prefix: pathPrefix.optional(), // a collection may name its own prefix instead (P7.2 D4)
    key_env: envName.optional(), // the agent key, named by variable ...
    key_file: name.optional(), // ... or by a file that holds only the key. Never the key itself (P6.4 D8)
    // Limits are inside this connector (P7.3 D3). Defaults are design numbers until Rift states its own (P6.4 B-5).
    max_file_bytes: z.number().int().positive().max(limits.inline_limit).default(limits.inline_limit),
    max_files_per_batch: z.number().int().positive().default(128),
    max_removes_per_batch: z.number().int().nonnegative().default(100),
    max_path_length: z.number().int().positive().default(512),
  })
  .refine((s) => (s.key_env === undefined) !== (s.key_file === undefined), {
    message: 'set key_env or key_file, exactly one (P6.4 D8)',
    path: ['key_env'],
  });
export type RiftSettings = z.output<typeof riftSettings>;

// P7.2 D3, D7, and Q11 (P6 Q8): `append_dedup` keeps files that left Drive, `overwrite` mirrors the prefix. Rift
// accepts files only, until P6 Q1 is resolved. Both lists come from the contract's enums, not from a second copy.
const declaration: DestinationDeclaration = {
  accepts: nature.extract(['files']).options,
  sync_modes: destinationSyncMode.exclude(['append']).options,
};

// ---- paths (P6.4 D3): pure, so the rules read as data ---------------------------

// One Drive name made safe for Rift, in one fixed way, so the same name always gives the same path.
export function safeSegment(raw: string): string {
  const clean = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '') // control characters
    .replace(/[\\/]/g, '_') // a separator inside one name
    .replace(/^[ .]+|[ .]+$/g, ''); // leading and trailing spaces and dots
  return clean === '' ? '_' : clean;
}

const tagOf = (ref: string): string => createHash('sha1').update(ref).digest('hex').slice(0, 8);

// The path of one file under the prefix: its folders, then its name. With a `tag`, the tag is added before the extension
// and the name is cut to fit, which is how a collision or an over-long path is kept unique. Undefined when it cannot fit.
export function riftPath(prefix: string[], rel: string, maxLength: number, tag?: string): string | undefined {
  const parts = rel.split('/').map(safeSegment);
  const fileName = parts.pop() ?? '_';
  const folders = [...prefix, ...parts];
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot) : '';
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const build = (s: string) => [...folders, `${s}${tag === undefined ? '' : `-${tag}`}${ext}`].join('/');
  if (tag === undefined) return build(stem).length <= maxLength ? build(stem) : undefined;
  const room = maxLength - build('').length;
  return room < 1 ? undefined : build(stem.slice(0, room));
}

// ---- the connector ----------------------------------------------------------------

const statReply = z.looseObject({ checksum: z.string().min(1) });
// Rift's file routes refuse the agent key (rk_). The key is exchanged at POST /v1/agent/session for a session token (rst_)
// that lasts expires_in seconds (1800 in practice). The token is renewed a minute before it expires.
const sessionReply = z.looseObject({ session_token: z.string().min(1), expires_in: z.number().positive() });
const md5 = (bytes: Buffer): string => createHash('md5').update(bytes).digest('hex');

// The Rift key, read from its variable or its file (P6.4 D8). Read at open, so a missing reference fails Check (exit 2)
// before any request. The key is held in memory and is never put in a message.
function riftKey(s: RiftSettings, env: Env): string {
  if (s.key_env !== undefined) {
    const value = env[s.key_env];
    if (!value) throw new OrbitError('config', `environment variable ${s.key_env} is not set`);
    return value;
  }
  if (s.key_file === undefined) throw new OrbitError('config', 'set key_env or key_file (P6.4 D8)');
  let text: string;
  try {
    text = readFileSync(s.key_file, 'utf8').trim();
  } catch (e) {
    throw new OrbitError('config', `cannot read key_file ${s.key_file}`, { cause: e });
  }
  if (!text) throw new OrbitError('config', `key_file ${s.key_file} is empty`);
  return text;
}

// A conditional change needs its precondition: create only when the path is absent, or change only when the checksum
// is still the one read (P6.4 D4). `If-Match` and `If-None-Match` are the standard words for both.
const precondition = (checksum: string | undefined): Record<string, string> =>
  checksum === undefined ? { 'If-None-Match': '*' } : { 'If-Match': checksum };

export function openRift(settings: RiftSettings, env: Env, opts: DestinationOpts = {}): Destination {
  const key = riftKey(settings, env);
  // P7.2 D4: the collection's own prefix, when it names one; else the job's.
  const prefix = opts.collection_target !== undefined ? pathPrefix.parse(opts.collection_target) : (settings.path_prefix ?? []);
  const label = `${settings.space}@${settings.branch}`;
  const http = httpClient({ label, fetch: opts.fetch, retry: opts.retry, onRetry: opts.onRetry });
  const base = new URL(`/v1/ws/${encodeURIComponent(settings.space)}`, settings.base_url).href;

  // The session token is held in memory only: never logged, never in an error message. A 401 on a file route renews it
  // once, so a run that outlives a token still finishes; a second 401 is the caller's to classify.
  let session: { token: string; expiresAt: number } | undefined;
  async function sessionToken(renew: boolean): Promise<string> {
    if (!renew && session !== undefined && Date.now() < session.expiresAt - limits.session_renew_ms) return session.token;
    const r = await http.exchange(new URL('/v1/agent/session', settings.base_url).href, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const parsed = sessionReply.safeParse(safeJson(r.text));
    if (!r.ok || !parsed.success) {
      throw new OrbitError('destination', `${label}: the agent key was not exchanged for a session (HTTP ${r.status})`, {
        details: { class: CLASS_OF_STATUS[r.status] ?? 'destination' },
      });
    }
    session = { token: parsed.data.session_token, expiresAt: Date.now() + parsed.data.expires_in * 1000 };
    return session.token;
  }
  const send = async (url: string, init: RequestInit): Promise<Reply> => {
    const call = async (renew: boolean) =>
      http.exchange(url, { ...init, headers: { Authorization: `Bearer ${await sessionToken(renew)}`, ...init.headers } });
    const first = await call(false);
    return first.status === 401 ? call(true) : first;
  };
  const refuse = (r: Refusal) => http.refusedError(r, { class: CLASS_OF_STATUS[r.status] ?? 'destination' });
  const objectUrl = (path: string) => {
    const url = new URL(`${base}/object`);
    url.searchParams.set('ref', settings.branch);
    url.searchParams.set('path', path);
    return url.href;
  };

  // The checksum of the file at the path on the branch, or undefined when there is none.
  async function statOf(path: string): Promise<string | undefined> {
    const url = new URL(`${base}/stat`);
    url.searchParams.set('ref', settings.branch);
    url.searchParams.set('path', path);
    return http.retrying<string | undefined>('stat', async (): Promise<Step<string | undefined>> => {
      const r = await send(url.href, { method: 'GET' });
      if (r.status === 404) return { done: true, value: undefined };
      const bad = http.classify(r);
      if (bad === undefined) {
        const parsed = statReply.safeParse(safeJson(r.text));
        if (!parsed.success) throw new OrbitError('destination', `${label}: stat reply has no checksum`);
        return { done: true, value: parsed.data.checksum };
      }
      if ('refused' in bad) throw refuse(bad);
      return bad;
    });
  }

  // One conditional put or delete, staged on the branch and not yet committed (P6.4 D5). A refused precondition comes
  // back as 'precondition' so the caller can read the path again; it is not thrown.
  async function change(what: 'put' | 'delete', path: string, checksum: string | undefined, body?: Buffer): Promise<'done' | 'precondition'> {
    return http.retrying<'done' | 'precondition'>(what, async (): Promise<Step<'done' | 'precondition'>> => {
      // Rift's put is POST /put with the branch, path and bytes in the body; its object route takes DELETE only (probed
      // with OPTIONS: `object` allows DELETE, `put` allows POST). A delete is DELETE on the object route.
      const r = await send(what === 'put' ? `${base}/put` : objectUrl(path), {
        method: what === 'put' ? 'POST' : 'DELETE',
        headers: { ...precondition(checksum), ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify({ branch: settings.branch, path, content_base64: body.toString('base64') }) }),
      });
      if (r.status === 412) return { done: true, value: 'precondition' };
      const bad = http.classify(r);
      if (bad === undefined) return { done: true, value: 'done' };
      if ('refused' in bad) throw refuse(bad);
      return bad;
    });
  }

  // P6.4 D4, D7: a refused precondition means the path changed since it was read. Read it once more and try once more.
  async function settle(
    what: 'put' | 'delete',
    path: string,
    read: string | undefined,
    body?: Buffer,
  ): Promise<{ state: 'done' | 'conflict' | 'same' | 'gone' }> {
    let checksum = read;
    for (let attempt = 1; attempt <= limits.session_attempts; attempt++) {
      const outcome = await change(what, path, checksum, body);
      if (outcome === 'done') return { state: 'done' };
      checksum = await statOf(path);
      if (what === 'put' && body !== undefined && checksum === md5(body)) return { state: 'same' };
      if (what === 'delete' && checksum === undefined) return { state: 'gone' };
    }
    return { state: 'conflict' };
  }

  async function commit(message: string): Promise<void> {
    await http.retrying<void>('commit', async (): Promise<Step<void>> => {
      const r = await send(`${base}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: settings.branch, message }),
      });
      const bad = http.classify(r);
      if (bad === undefined) return DONE;
      if ('refused' in bad) throw refuse(bad);
      return bad;
    });
  }

  // Where a file goes. The plain path when it fits and is free; else a tagged one. Undefined when neither fits.
  function place(rel: string, ref: string, taken?: Set<string>): { path: string } | { reason: string } {
    const plain = riftPath(prefix, rel, settings.max_path_length);
    const free = (p: string | undefined) => p !== undefined && !taken?.has(p.toLowerCase());
    const path = free(plain) ? plain : riftPath(prefix, rel, settings.max_path_length, tagOf(ref));
    if (path === undefined) return { reason: 'path_too_long' };
    if (taken?.has(path.toLowerCase())) return { reason: 'path_collision' };
    taken?.add(path.toLowerCase());
    return { path };
  }

  return {
    note:
      'Rift: a dry run shows the one commit this batch would make. It reads no file and no branch, so it cannot show which files are unchanged or refused.',

    // Read from settings only: no request. `bytes` is the most one file may carry; a commit is not split by bytes.
    async describe(): Promise<Table> {
      return {
        key: [],
        columns: [],
        declaration,
        max_batch: { rows: settings.max_files_per_batch, bytes: settings.max_file_bytes },
      };
    },

    summary() {
      return { space: settings.space, branch: settings.branch, path_prefix: prefix.join('/') };
    },

    // A dry run shows the commit. Rift's own refusals are not known until a real write (P6.4 D5).
    plan(_table: Table, items: Payload[]) {
      return { requests: items.length ? [items] : [], rejected: [] };
    },

    // One batch: each file is staged, then one commit carries the cursor (P6.4 D5). Nothing staged, nothing committed.
    async send(_table: Table, items: Payload[], opts: SendOpts): Promise<Sent> {
      const parsed = z.array(fileItem).safeParse(items);
      if (!parsed.success) throw new OrbitError('internal', 'the Rift destination takes file changes only; a row reached it');
      const batch: FileItem[] = parsed.data;
      if (batch.length > settings.max_files_per_batch) {
        throw new OrbitError('destination', `${batch.length} files in one batch; max_files_per_batch is ${settings.max_files_per_batch}`);
      }

      // P6.4 D7: a mirror's removals are capped, so a lost permission cannot empty the branch. A move's removal is not counted.
      const mirrored = batch.filter((i) => i.change.op === 'remove' && !i.change.moved && opts.sync_mode === 'overwrite').length;
      if (mirrored > settings.max_removes_per_batch) {
        throw new OrbitError('destination', `${mirrored} removals in one batch; max_removes_per_batch is ${settings.max_removes_per_batch}`, {
          details: { class: 'removal_cap', removals: mirrored, max_removes_per_batch: settings.max_removes_per_batch },
        });
      }

      const out: Sent = { sent: 0, key_exists: 0, rejected: [] };
      const taken = new Set<string>();
      let removed = 0;

      for (const { change, source_ref } of batch) {
        if (change.op === 'remove') {
          // keep (append_dedup) leaves a removed file on the branch; a move's old path always goes (P6.4 D3, D7).
          if (!change.moved && opts.sync_mode !== 'overwrite') continue;
          const placed = place(change.path, source_ref);
          if (!('path' in placed)) continue; // an unplaceable old path names nothing on the branch
          const current = await statOf(placed.path);
          if (current === undefined) continue; // absent: already done (P6.4 L2)
          const r = await settle('delete', placed.path, current);
          if (r.state === 'done') removed++;
          else if (r.state === 'conflict') out.rejected.push({ source_ref, reason: 'outcome_unknown', hint: 'the path changed twice during the removal' });
          continue;
        }

        const placed = place(change.path, source_ref, taken);
        if (!('path' in placed)) {
          out.rejected.push({ source_ref, reason: placed.reason });
          continue;
        }
        // The size is read before the bytes, so an oversize file is refused without being loaded.
        const size = await stat(change.local_path).then((s) => s.size, (e: unknown) => {
          throw new OrbitError('source', `cannot read ${change.local_path}`, { cause: e });
        });
        if (size > settings.max_file_bytes) {
          out.rejected.push({ source_ref, reason: 'too_large', hint: `${size} bytes; max_file_bytes is ${settings.max_file_bytes}` });
          continue;
        }
        const bytes = await readFile(change.local_path);
        // P6.4 D6: identical content is not written. The checksum on the branch is read before any write.
        const current = await statOf(placed.path);
        if (current === md5(bytes)) {
          out.key_exists++;
          continue;
        }
        const r = await settle('put', placed.path, current, bytes);
        if (r.state === 'same') out.key_exists++;
        else if (r.state === 'done') out.sent++;
        else out.rejected.push({ source_ref, reason: 'outcome_unknown', hint: 'the path changed twice during the write' });
      }

      // Nothing staged: nothing to commit, and the batch is acknowledged (P6.4 L1).
      if (out.sent + removed === 0) return out;
      const cursor = Buffer.from(JSON.stringify(opts.cursor_after)).toString('base64url');
      const message = `orbit: ${out.sent} written, ${removed} removed, ${out.key_exists} unchanged\norbit-cursor: ${cursor}`;
      if (message.length > limits.commit_message_max) {
        throw new OrbitError('destination', `the cursor does not fit in a commit message (${message.length} > ${limits.commit_message_max} characters)`);
      }
      await commit(message);
      return out;
    },
  };
}

export const riftDestination: DestinationConnector<typeof riftSettings> = {
  settings: riftSettings,
  open: openRift,
};

export const adapter = { name: 'rift', destinations: { rift: riftDestination } };
