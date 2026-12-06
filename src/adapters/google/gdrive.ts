import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { Env, Job } from '../../config.ts';
import { sourceCollection, type SourceCollection } from '../../contract.ts';
import { OrbitError, safeJson } from '../../error.ts';
import { accountCredential, reconnect } from '../../grant.ts';
import { httpClient, parseRetryAfter, type Reply, type Step } from '../../http.ts';
import { accountRef } from '../../oauth.ts';
import { limits } from './limits.ts';
import type { Reject } from '../../rejects.ts';
import { storedCursor } from '../../state.ts';
import { openVault } from '../../vault.ts';
import type { Batch, FileChange, FileItem, Json, Source, SourceOpts } from '../../source.ts';

// P6.2 / P6.3: a Google Drive folder tree (or one shared drive) as file batches (P6.1 D5). Read-only: a folder or a shared
// drive needs `drive.readonly` (P6.2 D7); `picked` reads the files a person chose in Google's Picker, which `drive.file` allows
// (P6.9 D2). Each run lists the whole selection and compares it with the cursor: a file is new, moved, changed or gone. Bytes go to a work folder under the state dir and are deleted once their batch is acknowledged.

// ---- settings -------------------------------------------------------------------------------------------------------

export const gdriveSettings = z
  .strictObject({
    type: z.literal('gdrive'),
    // The connected account that reads (P6.7 D10): `local:<integration>` after `orbit auth <integration>`, or a vault id.
    account: accountRef,
    folder_id: z.string().min(1).optional(), // a folder's tree; "root" names My Drive
    shared_drive_id: z.string().min(1).optional(), // a whole shared drive
    picked: z.literal(true).optional(), // the files the account's person picked (P6.9 D2); a hosted account only
    recursive: z.boolean().default(true), // false: the root's own files and no subfolders
  })
  .refine((s) => [s.folder_id, s.shared_drive_id, s.picked].filter((x) => x !== undefined).length === 1, {
    message: 'set folder_id, shared_drive_id or picked, exactly one (P6.2 D3, P6.9 D2)',
    path: ['folder_id'],
  });
export type GdriveConfig = z.output<typeof gdriveSettings>;

// ---- fixed facts ----------------------------------------------------------------------------------------------------

const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut'; // skipped: it can leave the tree or loop (P6.2 D4)
const GOOGLE_NATIVE = 'application/vnd.google-apps.';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
// P6.3 D6, proposed defaults (gate Q5): Google-native files leave as Office files, which keep their content. Any other
// Google-native type (drawings, forms, sites, ...) is skipped and counted.
const EXPORTS: Record<string, { mime: string; ext: string }> = {
  'application/vnd.google-apps.document': { mime: DOCX, ext: '.docx' },
  'application/vnd.google-apps.spreadsheet': { mime: XLSX, ext: '.xlsx' },
  'application/vnd.google-apps.presentation': { mime: PPTX, ext: '.pptx' },
};
// The most files one batch carries when the destination names no limit. A destination's own limit lowers it (P6.4 D5).
// A download or export may take minutes; a reply that never finishes is still cut.
const NODE_FIELDS = 'id,name,mimeType,md5Checksum,version,capabilities/canDownload';
const FILE_FIELDS = `nextPageToken,files(${NODE_FIELDS})`;

// ---- wire shapes ----------------------------------------------------------------------------------------------------

const node = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  mimeType: z.string().min(1),
  md5Checksum: z.string().optional(),
  version: z.string().optional(),
  trashed: z.boolean().optional(), // asked for only when a file is read by id: a listing already leaves trash out
  capabilities: z.looseObject({ canDownload: z.boolean().optional() }).optional(),
});
type Node = z.output<typeof node>;
const listed = z.object({ nextPageToken: z.string().optional(), files: z.array(node).default([]) });
const rootReply = z.looseObject({ mimeType: z.string().optional() });

// The cursor: for each file id, the path it was last written to and its signature (version and checksum). A file that
// is not in the cursor has not been written yet.
const entry = z.strictObject({ path: z.string().min(1), sig: z.string() });
const cursorShape = z.strictObject({ files: z.record(z.string().min(1), entry) });
type Entry = z.output<typeof entry>;

// ---- helpers --------------------------------------------------------------------------------------------------------

// A Drive name as one path segment. A "/" inside a name is escaped here (P6.1 D5); the sink makes the rest safe.
const segment = (raw: string): string => raw.replace(/\//g, '_') || '_';

// Version rises on every change, and the checksum is there for binaries (P6.3 D5). Either changing is a change.
const sigOf = (n: Node): string => `${n.version ?? ''}|${n.md5Checksum ?? ''}`;

// Two live files with one path would collide at the sink. The later one (by id, for a stable choice) gets its id in the name.
function tagged(path: string, id: string): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf('.');
  const ext = dot > 0 ? file.slice(dot) : '';
  const stem = dot > 0 ? file.slice(0, dot) : file;
  return `${dir}${stem}-${id.slice(0, 8)}${ext}`;
}

interface Live {
  id: string;
  path: string;
  sig: string;
  canDownload: boolean;
  export?: { mime: string; ext: string };
}

// One change the batch will carry. A move is a removal of the old path and a put of the new one (P6.1 D5).
type Planned = { kind: 'gone'; id: string; path: string } | { kind: 'put'; live: Live; old?: string };

// ---- the source -----------------------------------------------------------------------------------------------------

export function gdriveSource(job: Job, cfg: GdriveConfig, env: Env, opts: SourceOpts): Source {
  // P6.6 D1: the token provider renews the account's grant; this source never sees a refresh token.
  const cred = accountCredential(cfg.account, {
    env,
    stateDir: opts.stateDir,
    integrations: opts.integrations,
    log: opts.log,
    stop: opts.stop,
    fetch: opts.fetch,
    retry: opts.retry,
  });
  const http = httpClient({ label: `${job.name} (gdrive)`, fetch: opts.fetch, retry: opts.retry });
  const fetchFn = opts.fetch ?? fetch;
  const rootId = cfg.folder_id ?? cfg.shared_drive_id ?? ''; // the schema makes exactly one of them set
  const work = join(opts.stateDir, 'work', job.name);
  const counters = {
    requests: 0,
    files_listed: 0,
    files_downloaded: 0,
    files_exported: 0,
    skipped_shortcut: 0,
    skipped_unsupported: 0,
    skipped_folder: 0, // picked mode only: what a picked folder exposes is not known (P6.9 B-16)
  };

  const driveError = (what: string, r: Reply): OrbitError =>
    r.status === 401
      ? new OrbitError('auth', `${what}: Drive refused the grant of account ${cfg.account}. ${reconnect(cfg.account).text}`, {
          details: { class: 'auth', account: cfg.account, command: reconnect(cfg.account).command },
        })
      : new OrbitError('source', `${what}: Drive answered ${r.status || r.error || 'no reply'}`, {
          details: { class: r.status === 403 ? 'forbidden' : 'upstream', status: r.status },
        });

  // One Drive request with the grant's token. A 401 renews the token once (P6.6 D5). Transient answers are retried under
  // the shared budget (P1.2 D4). A file request writes its reply to `file`. Returns the last reply; the caller judges it.
  async function call(what: string, url: string, file?: string): Promise<Reply> {
    let renewed = false;
    return http.retrying<Reply>(what, async (): Promise<Step<Reply>> => {
      const headers = await cred.headers();
      counters.requests++;
      const r = file === undefined ? await http.exchange(url, { headers }) : await download(url, file, headers);
      if (r.status === 401 && !renewed) {
        renewed = await cred.recover(headers);
        return { done: false, why: '401: access token renewed' };
      }
      if (r.ok) return { done: true, value: r };
      if (r.status === 403 && /rateLimitExceeded/.test(r.text)) return { done: false, why: '403 rate limit' };
      const bad = http.classify(r);
      if (bad === undefined || 'refused' in bad) return { done: true, value: r };
      return bad;
    });
  }

  // The body of a reply, written to `file`. A failed reply comes back with its status and text, as any other.
  async function download(url: string, file: string, headers: Record<string, string>): Promise<Reply> {
    let res: Response;
    try {
      res = await fetchFn(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(limits.drive_transfer_timeout_ms) });
    } catch (e) {
      return { ok: false, status: 0, text: '', error: e instanceof Error ? e.message : String(e) };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, text: await res.text(), retryAfterMs: parseRetryAfter(res.headers.get('retry-after')) };
    }
    if (res.body === null) return { ok: false, status: 0, text: '', error: 'empty body' };
    try {
      await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
    } catch (e) {
      return { ok: false, status: 0, text: '', error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true, status: res.status, text: '' };
  }

  // The root must exist and be reachable with this grant (P6.2 D6). Returns why it cannot be read, or null.
  async function rootReason(): Promise<string | null> {
    if (cfg.picked) return pickedIds().length === 0 ? `${cfg.account} has no picked files; the person picks them when connecting` : null;
    const url =
      cfg.shared_drive_id !== undefined
        ? `${API}/drives/${encodeURIComponent(cfg.shared_drive_id)}?fields=id,name`
        : `${API}/files/${encodeURIComponent(rootId)}?fields=id,name,mimeType&supportsAllDrives=true`;
    const r = await call('root', url);
    if (r.status === 404) throw new OrbitError('config', `${cfg.shared_drive_id ?? cfg.folder_id} was not found, or it is not shared with this account`);
    if (!r.ok) throw driveError('root', r);
    const parsed = rootReply.safeParse(safeJson(r.text));
    if (parsed.success && parsed.data.mimeType !== undefined && parsed.data.mimeType !== FOLDER) {
      return `${rootId} is not a folder (P6.2 D3)`;
    }
    return null;
  }

  // Every live child of one folder, page by page. Drive has no recursive listing (P6.2 D3).
  async function children(parent: string): Promise<Node[]> {
    const out: Node[] = [];
    let page: string | undefined;
    do {
      const q = new URLSearchParams({
        q: `'${parent.replace(/['\\]/g, '\\$&')}' in parents and trashed = false`,
        fields: FILE_FIELDS,
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        ...(cfg.shared_drive_id !== undefined && { corpora: 'drive', driveId: cfg.shared_drive_id }),
      });
      if (page !== undefined) q.set('pageToken', page);
      const r = await call(`list ${parent}`, `${API}/files?${q}`);
      if (!r.ok) throw driveError(`listing ${parent}`, r);
      const parsed = listed.safeParse(safeJson(r.text));
      if (!parsed.success) throw new OrbitError('source', `listing ${parent}: Drive's reply has an unexpected shape`);
      out.push(...parsed.data.files);
      page = parsed.data.nextPageToken;
    } while (page !== undefined);
    return out;
  }

  // The live tree under the root. A file is listed once, however many parents it names (P6.2 D5).
  async function walk(): Promise<Live[]> {
    const seen = new Set<string>();
    const found: Live[] = [];
    const queue: { id: string; path: string[] }[] = [{ id: rootId, path: [] }];
    for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
      for (const n of await children(at.id)) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        if (n.mimeType === FOLDER) {
          if (cfg.recursive) queue.push({ id: n.id, path: [...at.path, segment(n.name)] });
          continue;
        }
        const f = file(n, at.path);
        if (f !== undefined) found.push(f);
      }
    }
    return found;
  }

  // The files a person picked (P6.9 D2, L3): this account's selection and no other. A file Drive no longer shows to the app
  // (deleted, unshared, or access removed) is simply not live, so the sink drops it like any file that left a folder.
  async function pickedTree(): Promise<Live[]> {
    const found: Live[] = [];
    for (const id of pickedIds()) {
      const q = new URLSearchParams({ fields: `${NODE_FIELDS},trashed`, supportsAllDrives: 'true' });
      const r = await call(`get ${id}`, `${API}/files/${encodeURIComponent(id)}?${q}`);
      if (r.status === 404) continue;
      if (!r.ok) throw driveError(`reading ${id}`, r);
      const parsed = node.safeParse(safeJson(r.text));
      if (!parsed.success) throw new OrbitError('source', `reading ${id}: Drive's reply has an unexpected shape`);
      const n = parsed.data;
      if (n.trashed === true) continue;
      if (n.mimeType === FOLDER) {
        counters.skipped_folder++;
        continue;
      }
      const f = file(n, []);
      if (f !== undefined) found.push(f);
    }
    return found;
  }

  // The selection stored for this account. A vanished account is an error, never an empty selection: that would drop every file.
  function pickedIds(): string[] {
    const a = openVault(opts.stateDir, env).read(cfg.account);
    if (a === undefined) throw new OrbitError('config', `no connected account ${cfg.account}. ${reconnect(cfg.account).text}`);
    return a.selection ?? [];
  }

  // One Drive node as a file to sync under `dir`, or undefined when it is skipped and counted (P6.2 D4, P6.3 D6).
  function file(n: Node, dir: string[]): Live | undefined {
    if (n.mimeType === SHORTCUT) {
      counters.skipped_shortcut++;
      return undefined;
    }
    const exp = EXPORTS[n.mimeType];
    if (n.mimeType.startsWith(GOOGLE_NATIVE) && exp === undefined) {
      counters.skipped_unsupported++;
      return undefined;
    }
    counters.files_listed++;
    const name = exp === undefined ? n.name : `${n.name}${exp.ext}`;
    return {
      id: n.id,
      path: [...dir, segment(name)].join('/'),
      sig: sigOf(n),
      canDownload: n.capabilities?.canDownload !== false,
      ...(exp && { export: exp }),
    };
  }

  // Paths must be unique across the whole run, not only within a batch (the sink checks one batch at a time).
  function unique(found: Live[]): Live[] {
    found.sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
    const taken = new Set<string>();
    for (const f of found) {
      if (taken.has(f.path.toLowerCase())) f.path = tagged(f.path, f.id);
      taken.add(f.path.toLowerCase());
    }
    return found;
  }

  const refusalReason = (r: Reply): string => {
    if (r.status === 403 && /exportSizeLimitExceeded/.test(r.text)) return 'export_too_large';
    if (r.status === 403) return 'forbidden';
    if (r.status === 404) return 'not_found';
    return `drive_${r.status || 'network'}`;
  };

  // The changes between the cursor and the live tree, in order: removals first, then puts by path (P6.3 D3).
  function planFor(prior: Record<string, Entry>, live: Live[]): Planned[] {
    const liveIds = new Set(live.map((l) => l.id));
    const plan: Planned[] = [];
    for (const [id, p] of Object.entries(prior)) if (!liveIds.has(id)) plan.push({ kind: 'gone', id, path: p.path });
    for (const l of live) {
      const p = prior[l.id];
      if (p === undefined) plan.push({ kind: 'put', live: l });
      else if (p.path !== l.path) plan.push({ kind: 'put', live: l, old: p.path }); // a move, edited or not
      else if (p.sig !== l.sig) plan.push({ kind: 'put', live: l });
    }
    return plan;
  }

  return {
    async check() {
      return rootReason();
    },

    stats: () => ({ ...counters }),

    // A file is identified by its path on the branch (what the sink keys on), so `append_dedup` needs no other key.
    catalog(): SourceCollection[] {
      return [sourceCollection.parse({ name: 'files', nature: 'files', sync_modes: ['full_refresh'], default_primary_key: ['path'] })];
    },

    async *batches(after: Json | null, run: { dryRun?: boolean; batch_rows?: number } = {}): AsyncGenerator<Batch> {
      const prior: Record<string, Entry> = after === null ? {} : storedCursor(cursorShape, job, after).files;
      const dry = run.dryRun === true;
      // A moved file is two changes that must share a batch, so a batch holds at least two.
      const limit = Math.max(2, Math.min(run.batch_rows ?? limits.drive_files_per_batch, limits.drive_files_per_batch));
      if (!dry) {
        await rm(work, { recursive: true, force: true });
        await mkdir(work, { recursive: true, mode: 0o700 });
      }
      try {
        const plan = planFor(prior, unique(cfg.picked ? await pickedTree() : await walk()));
        const state: Record<string, Entry> = { ...prior };
        let files: FileItem[] = [];
        let rejected: Reject[] = [];
        let local: string[] = [];
        let n = 0;
        // A batch's cursor is the state after its own changes; the next batch starts from there.
        const flush = (): Batch => ({ rows: [], refs: [], cursorAfter: { files: { ...state } }, files, rejected });

        for (const step of plan) {
          const need = step.kind === 'put' && step.old !== undefined ? 2 : 1;
          if (files.length > 0 && files.length + need > limit) {
            yield flush();
            for (const f of local) await rm(f, { force: true });
            files = [];
            rejected = [];
            local = [];
          }

          if (step.kind === 'gone') {
            delete state[step.id];
            files.push({ change: { op: 'remove', path: step.path, moved: false }, source_ref: `drive:${step.id}` });
            continue;
          }

          const { live } = step;
          const ref = `drive:${live.id}`;
          if (!live.canDownload) {
            rejected.push({ source_ref: ref, reason: 'forbidden', hint: live.path });
            continue;
          }
          // A dry run downloads nothing (P6.3 dry run); the sink's plan does not read the file.
          let bytes = join(work, 'dry-run');
          if (!dry) {
            bytes = join(work, `${++n}`);
            const url = live.export
              ? `${API}/files/${encodeURIComponent(live.id)}/export?mimeType=${encodeURIComponent(live.export.mime)}`
              : `${API}/files/${encodeURIComponent(live.id)}?alt=media&supportsAllDrives=true`;
            const r = await call(`fetch ${live.id}`, url, bytes);
            if (r.status === 401) throw driveError(`fetch ${live.id}`, r);
            if (!r.ok) {
              rejected.push({ source_ref: ref, reason: refusalReason(r), hint: live.path });
              continue;
            }
            counters[live.export ? 'files_exported' : 'files_downloaded']++;
            local.push(bytes);
          }

          const changes: FileChange[] =
            step.old === undefined
              ? [{ op: 'put', path: live.path, local_path: bytes }]
              : [
                  { op: 'remove', path: step.old, moved: true },
                  { op: 'put', path: live.path, local_path: bytes },
                ];
          state[live.id] = { path: live.path, sig: live.sig };
          for (const change of changes) files.push({ change, source_ref: ref });
        }

        if (files.length > 0 || rejected.length > 0) yield flush();
      } finally {
        if (!dry) await rm(work, { recursive: true, force: true });
      }
    },
  } satisfies Source;
}
