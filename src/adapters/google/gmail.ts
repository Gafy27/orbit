import { z } from 'zod';
import type { Env, Job } from '../../config.ts';
import { sourceCollection, type SourceCollection } from '../../contract.ts';
import { OrbitError, safeJson } from '../../error.ts';
import { accountCredential, reconnect } from '../../grant.ts';
import { httpClient, type Reply, type Step } from '../../http.ts';
import { accountRef } from '../../oauth.ts';
import { limits } from './limits.ts';
import type { Batch, Json, Row, Source, SourceOpts } from '../../source.ts';

// A Gmail mailbox, or the part of it a search selects, read with a person's grant (P6.6 D1). Each message is one row, keyed by
// its id: its headers, its plain text and the names of its attachments. The source is full refresh: every run lists the
// selection and reads each message again. Gmail's history would name deletions, but a row source has no delete, so it is not
// used. The scope is gmail.readonly, a restricted one: the integration must be personal (P6.9 L1).

// ---- settings -------------------------------------------------------------------------------------------------------

export const gmailSettings = z.strictObject({
  type: z.literal('gmail'),
  // The connected account that reads: `local:<integration>` after `orbit auth <integration>`, or a vault id.
  account: accountRef,
  // Gmail's search syntax, as the search box takes it, such as "in:inbox -category:promotions" or "after:2026/01/01".
  // Absent: every message Gmail lists, which leaves out spam and trash.
  query: z.string().min(1).optional(),
});
export type GmailConfig = z.output<typeof gmailSettings>;

// ---- fixed facts ----------------------------------------------------------------------------------------------------

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
// The most rows one batch carries when the destination names no limit. A destination's own limit lowers it (P6.4 D5).
// Gmail spends its quota per request; a 403 or 429 that says so is waited out, and any other refusal is final.
const RATE_LIMITED = /rateLimitExceeded|userRateLimitExceeded|Rate Limit Exceeded|Too many concurrent requests/;

// ---- wire shapes ----------------------------------------------------------------------------------------------------

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value?: string }[];
  body?: { data?: string };
  parts?: Part[];
}
// A message's MIME tree. Gmail's body data is base64url; an attachment's body carries an id instead, and no data.
const part: z.ZodType<Part> = z.lazy(() =>
  z.looseObject({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.looseObject({ name: z.string(), value: z.string().optional() })).optional(),
    body: z.looseObject({ data: z.string().optional() }).optional(),
    parts: z.array(part).optional(),
  }),
);

const message = z.looseObject({
  id: z.string().min(1),
  threadId: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  internalDate: z.string().optional(), // milliseconds since the epoch, as Gmail sends an int64: a string
  sizeEstimate: z.number().optional(),
  payload: part.optional(),
});
type Message = z.output<typeof message>;

// messages.list leaves `messages` out when nothing matches.
const listed = z.object({
  messages: z.array(z.looseObject({ id: z.string().min(1) })).optional(),
  nextPageToken: z.string().optional(),
});

// ---- helpers --------------------------------------------------------------------------------------------------------

// The value of the first header with this name, the case of the name ignored.
const headerOf = (root: Part | undefined, name: string): string | null => {
  const want = name.toLowerCase();
  return root?.headers?.find((h) => h.name.toLowerCase() === want)?.value ?? null;
};

// Every part of a message, the root first, then its sub-parts depth first.
const partsOf = (root: Part | undefined): Part[] => (root === undefined ? [] : [root, ...(root.parts ?? []).flatMap(partsOf)]);

// The body parts of one type, decoded. A part with a file name is an attachment, not body text.
const bodiesOf = (root: Part | undefined, mime: string): string[] =>
  partsOf(root).flatMap((p) => (p.mimeType === mime && !p.filename && p.body?.data ? [Buffer.from(p.body.data, 'base64url').toString('utf8')] : []));

// Markup removed, for a message that has only HTML. Crude on purpose: it is for search and reading, not for rendering.
const withoutMarkup = (html: string): string =>
  html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&') // last, so "&amp;lt;" stays as "&lt;"
    .replace(/\s+/g, ' ')
    .trim();

// The message's text: its text/plain parts; when it has none, its text/html parts with the markup removed. Null when it has neither.
const textOf = (root: Part | undefined): string | null => {
  const plain = bodiesOf(root, 'text/plain');
  if (plain.length > 0) return plain.join('\n');
  const html = bodiesOf(root, 'text/html');
  return html.length > 0 ? html.map(withoutMarkup).join('\n') : null;
};

// One message as a row. Every field is always present; a field Gmail did not send is null.
function rowOf(m: Message): Row {
  const at = m.internalDate === undefined ? undefined : new Date(Number(m.internalDate));
  const attachments = partsOf(m.payload).flatMap((p) => (p.filename ? [p.filename] : []));
  return {
    id: m.id,
    thread_id: m.threadId ?? null,
    date: at !== undefined && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
    from: headerOf(m.payload, 'From'),
    to: headerOf(m.payload, 'To'),
    cc: headerOf(m.payload, 'Cc'),
    subject: headerOf(m.payload, 'Subject'),
    labels: (m.labelIds ?? []).join(','),
    snippet: m.snippet ?? null,
    body_text: textOf(m.payload),
    attachments: attachments.join(', '),
    size_bytes: m.sizeEstimate ?? null,
  };
}

// ---- the source -----------------------------------------------------------------------------------------------------

export function gmailSource(job: Job, cfg: GmailConfig, env: Env, opts: SourceOpts): Source {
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
  const http = httpClient({ label: `${job.name} (gmail)`, fetch: opts.fetch, retry: opts.retry });
  const counters = { requests: 0, messages_listed: 0, messages_read: 0, messages_gone: 0 };

  const gmailError = (what: string, r: Reply): OrbitError =>
    r.status === 401
      ? new OrbitError('auth', `${what}: Gmail refused the grant of account ${cfg.account}. ${reconnect(cfg.account).text}`, {
          details: { class: 'auth', account: cfg.account, command: reconnect(cfg.account).command },
        })
      : new OrbitError('source', `${what}: Gmail answered ${r.status || r.error || 'no reply'}`, {
          details: { class: r.status === 403 ? 'forbidden' : 'upstream', status: r.status },
        });

  // One Gmail request with the grant's token. A 401 renews the token once (P6.6 D5). Transient answers are retried under the
  // shared budget (P1.2 D4). A 404 comes back as a reply, for the caller to judge; so does any other final refusal.
  async function call(what: string, url: string): Promise<Reply> {
    let renewed = false;
    return http.retrying<Reply>(what, async (): Promise<Step<Reply>> => {
      const headers = await cred.headers();
      counters.requests++;
      const r = await http.exchange(url, { headers });
      if (r.status === 401 && !renewed) {
        renewed = await cred.recover(headers);
        return { done: false, why: '401: access token renewed' };
      }
      if (r.ok || r.status === 404) return { done: true, value: r };
      if ((r.status === 403 || r.status === 429) && RATE_LIMITED.test(r.text)) return { done: false, why: `${r.status} rate limit` };
      const bad = http.classify(r);
      if (bad === undefined || 'refused' in bad) return { done: true, value: r };
      return bad;
    });
  }

  // The ids of every message in the selection, page by page. Listed first, so the reads that follow cannot shift the pages.
  async function idsOf(): Promise<string[]> {
    const ids: string[] = [];
    let page: string | undefined;
    do {
      const q = new URLSearchParams({ maxResults: String(limits.gmail_page_size) });
      if (cfg.query !== undefined) q.set('q', cfg.query);
      if (page !== undefined) q.set('pageToken', page);
      const r = await call('list messages', `${API}/messages?${q}`);
      if (!r.ok) throw gmailError('listing messages', r);
      const parsed = listed.safeParse(safeJson(r.text));
      if (!parsed.success) throw new OrbitError('source', "listing messages: Gmail's reply has an unexpected shape");
      for (const m of parsed.data.messages ?? []) ids.push(m.id);
      page = parsed.data.nextPageToken;
    } while (page !== undefined);
    counters.messages_listed = ids.length;
    return ids;
  }

  // One message in full. A message gone since the listing (404) is skipped and counted, not an error.
  async function read(id: string): Promise<Message | undefined> {
    const r = await call(`read ${id}`, `${API}/messages/${encodeURIComponent(id)}?format=full`);
    if (r.status === 404) {
      counters.messages_gone++;
      return undefined;
    }
    if (!r.ok) throw gmailError(`reading ${id}`, r);
    const parsed = message.safeParse(safeJson(r.text));
    if (!parsed.success) throw new OrbitError('source', `reading ${id}: Gmail's reply has an unexpected shape`);
    counters.messages_read++;
    return parsed.data;
  }

  return {
    // `orbit check`: the grant reaches the mailbox. A refusal is an error, with the class the failure carries.
    async check() {
      const r = await call('profile', `${API}/profile`);
      if (!r.ok) throw gmailError('profile', r);
      return null;
    },

    stats: () => ({ ...counters }),

    // One collection, the messages. Keyed by id, so a message read again replaces its row.
    catalog(): SourceCollection[] {
      return [sourceCollection.parse({ name: 'messages', nature: 'records', sync_modes: ['full_refresh'], default_primary_key: ['id'] })];
    },

    // Full refresh: a stored cursor is not read, so every run reads the whole selection. The cursor records how many messages
    // the run had been through when the batch was made, for the state file only.
    async *batches(_after: Json | null, run: { dryRun?: boolean; batch_rows?: number } = {}): AsyncGenerator<Batch> {
      const limit = Math.max(1, Math.min(run.batch_rows ?? limits.gmail_messages_per_batch, limits.gmail_messages_per_batch));
      let rows: Row[] = [];
      let refs: string[] = [];
      let seen = 0;
      for (const id of await idsOf()) {
        const m = await read(id);
        seen++;
        if (m === undefined) continue;
        rows.push(rowOf(m));
        refs.push(id);
        if (rows.length === limit) {
          yield { rows, refs, cursorAfter: { seen } };
          rows = [];
          refs = [];
        }
      }
      if (rows.length > 0) yield { rows, refs, cursorAfter: { seen } };
    },
  } satisfies Source;
}
