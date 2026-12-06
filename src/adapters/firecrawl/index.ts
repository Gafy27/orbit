import { createHash } from 'node:crypto';
import { z } from 'zod';
import { apiError, type Answer, type Connector, type Request, type Step } from '../../connector.ts';
import { OrbitError } from '../../error.ts';
import type { Row } from '../../source.ts';

// P4.3. Firecrawl v2 in four modes: scrape (a fixed list of URLs), extract (the same URLs, each answered as a list of
// companies by Firecrawl's JSON extraction), crawl (a remote job, polled, then paged) and map (a site's links). Each mode
// has its own settings schema; the cursor is one union keyed by `phase`. Every value the API decides is read from its
// answer. The constants below are the ones the design fixes.

const DEFAULT_BASE = 'https://api.firecrawl.dev/v2'; // D2: the hosted address; a job may name another (self-hosted)
// P9.1 D4. Firecrawl's product facts, read from this one schema; the defaults are the values the design fixes.
const limits = z
  .strictObject({
    poll_start_ms: z.number().int().positive().default(5_000), // D3: the first pause between two polls of a crawl job
    poll_cap_ms: z.number().int().positive().default(30_000), // D3: the pause stops doubling here
    json_credits: z.number().int().nonnegative().default(4), // D4: the extra credits a page costs in the json format
    pace_ms: z.number().int().nonnegative().default(0), // D9: no minimum gap. Firecrawl's 429 answers and Retry-After pace the run
  })
  .parse({});

// ---- settings (D1, D2, D4, D7) -----------------------------------------------

// D7: the formats Orbit allows. Any other name is a config error. This list is the only place the names are written.
const format = z.enum(['markdown', 'html', 'rawHtml', 'links', 'summary', 'json']);
type Format = z.infer<typeof format>;
// D4: the extra credits per page a format adds on top of the one credit a page costs. Used by `orbit check`.
const EXTRA_CREDITS: Partial<Record<Format, number>> = { json: limits.json_credits };

const httpUrl = z.url({ protocol: /^https?$/ });
const baseUrl = httpUrl.default(DEFAULT_BASE).transform((u) => u.replace(/\/+$/, ''));

const withFormats = { formats: z.array(format).min(1).default(['markdown']) };
const withBase = { base_url: baseUrl };

// Firecrawl's own scope options (D1). Orbit adds none of its own, so the crawl body is these keys passed through.
const scope = {
  maxDiscoveryDepth: z.int().nonnegative().optional(),
  includePaths: z.array(z.string()).optional(),
  excludePaths: z.array(z.string()).optional(),
  crawlEntireDomain: z.boolean().optional(),
  allowSubdomains: z.boolean().optional(),
  sitemap: z.enum(['include', 'skip', 'only']).optional(),
  ignoreQueryParameters: z.boolean().optional(),
};

const crawl = z.strictObject({
  mode: z.literal('crawl'),
  url: httpUrl,
  // D4: no default. Firecrawl's own default is 10,000 pages, which is never used silently.
  limit: z.int({ error: 'a crawl needs an explicit limit (P4.3 D4)' }).positive(),
  ...scope,
  ...withFormats,
  ...withBase,
});
const scrape = z.strictObject({ mode: z.literal('scrape'), urls: z.array(httpUrl).min(1), ...withFormats, ...withBase });
const map = z.strictObject({ mode: z.literal('map'), url: httpUrl, ...withBase });

// extract (P4.3 D6, D8): one company list per page, from Firecrawl's JSON format. `prompt` steers the extraction;
// `include` is a regular expression (case-insensitive) that a company's name or one-liner must match to be kept,
// so an inclusion rule lives in the job's config and not in this file.
const regex = z.string().refine((s) => {
  try {
    void new RegExp(s, 'i');
    return true;
  } catch {
    return false;
  }
}, 'not a valid regular expression');
const extract = z.strictObject({
  mode: z.literal('extract'),
  urls: z.array(httpUrl).min(1),
  prompt: z.string().min(1).optional(),
  include: regex.optional(),
  ...withBase,
});

export const settings = z.discriminatedUnion('mode', [crawl, scrape, map, extract]);
export type Settings = z.output<typeof settings>;
type Crawl = Extract<Settings, { mode: 'crawl' }>;

// ---- answers (only the fields Orbit reads; zod drops the rest) ---------------

const started = z.object({ id: z.string().min(1) });

const page = z.object({
  markdown: z.string().nullish(),
  html: z.string().nullish(),
  links: z.array(z.string()).nullish(),
  metadata: z.object({
    sourceURL: z.string().min(1), // P4.2 D2: the key. Missing is a bad answer; the connector never guesses (B-5)
    statusCode: z.int().nullish(), // the site's own status (P4.3 D8)
    title: z.string().nullish(),
    description: z.string().nullish(),
    language: z.string().nullish(),
  }),
});
type Page = z.output<typeof page>;

const crawlStatus = z.object({
  status: z.enum(['scraping', 'completed', 'failed', 'cancelled']), // D3: the four states of a crawl job
  creditsUsed: z.number().nonnegative().optional(),
  next: httpUrl.nullish(),
  data: z.array(page).default([]),
});

const crawlErrors = z.object({
  errors: z.array(z.unknown()).default([]),
  robotsBlocked: z.array(z.unknown()).default([]),
});

const scraped = z.object({ data: page });

// The companies on one page (P4.3 D6). Only the fields the target table has; a website is left out on purpose, since
// listing pages link to the directory's own profile pages, not to the companies' sites.
const companyItem = z.object({
  company: z.string().min(1),
  one_liner: z.string().nullish(),
  batch: z.string().nullish(),
  funding_stage: z.string().nullish(),
});
const companyList = z.object({ companies: z.array(companyItem) });
const extracted = z.object({ data: z.object({ json: companyList }) });
// The JSON schema Firecrawl receives, generated from the zod schema above (no second copy to keep in step).
const { $schema: _draft, ...companyListJson } = z.toJSONSchema(companyList, { io: 'output' });
const COMPANY_LIST_SCHEMA = z.json().parse(companyListJson);
const mapped = z.object({
  links: z.array(z.object({ url: z.string().min(1), title: z.string().nullish(), description: z.string().nullish() })),
});

// ---- cursor (D3, D4, D6) -----------------------------------------------------

// `phase` says which request comes next. `scrape` holds a hash of the URL list (D6); `poll` holds the next pause.
const cursor = z
  .discriminatedUnion('phase', [
    z.strictObject({ phase: z.literal('scrape'), hash: z.string(), done: z.int().nonnegative() }),
    z.strictObject({ phase: z.literal('poll'), job: z.string().min(1), wait_ms: z.int().positive() }),
    z.strictObject({ phase: z.literal('page'), job: z.string().min(1), next: httpUrl }),
    z.strictObject({ phase: z.literal('errors'), job: z.string().min(1) }),
  ])
  .nullable();
type Cursor = z.output<typeof cursor>;
type CrawlCursor = Extract<NonNullable<Cursor>, { phase: 'poll' | 'page' | 'errors' }>;

// ---- helpers -----------------------------------------------------------------

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const compact = (row: Record<string, unknown>): Row => Object.fromEntries(Object.entries(row).filter(([, v]) => v != null));

// D8: one page, one row. Only the fields the answer carries; a missing field is left out, never padded.
const pageRow = (p: Page): Row =>
  compact({
    source_url: p.metadata.sourceURL,
    title: p.metadata.title,
    description: p.metadata.description,
    language: p.metadata.language,
    status_code: p.metadata.statusCode,
    markdown: p.markdown,
    content_hash: typeof p.markdown === 'string' ? sha256(p.markdown) : undefined,
    html: p.html,
    links: p.links,
  });

const scrapeHash = (urls: readonly string[]) => sha256(JSON.stringify(urls));

// D6: a scrape resumes at its stored count, unless the URL list changed; then it starts from the first URL.
// Scrape and extract share this cursor: both walk a URL list one page at a time.
const scrapeStart = (s: { urls: readonly string[] }, c: Cursor): number =>
  c?.phase === 'scrape' && c.hash === scrapeHash(s.urls) && c.done < s.urls.length ? c.done : 0;

// The step after one URL: the cursor moves on, or clears after the last URL so the next run walks the list again.
const afterPage = (s: { urls: readonly string[] }, c: Cursor, records: Step['records'], counters?: Step['counters']): Step => {
  const done = scrapeStart(s, c) + 1;
  const last = done >= s.urls.length;
  return {
    records,
    state: last ? null : { phase: 'scrape', hash: scrapeHash(s.urls), done },
    more: !last,
    ...(counters && { counters }),
  };
};

const urlAt = (urls: readonly string[], i: number): string => {
  const url = urls[i];
  if (url === undefined) throw new OrbitError('internal', `scrape index ${i} is past the URL list`);
  return url;
};

const mismatch = () =>
  new OrbitError('state', 'the stored cursor belongs to another mode of this job; reset the job state (P1.3)');

const jobUrl = (s: { base_url: string }, job: string) => `${s.base_url}/crawl/${encodeURIComponent(job)}`;
const get = (url: string, answers?: number[]): Request => ({
  method: 'GET',
  url,
  billable: false,
  repeatable: true,
  ...(answers && { answers }),
});

const crawlBody = ({ mode: _mode, base_url: _base, url, formats, ...scopeOptions }: Crawl) => ({
  url,
  ...scopeOptions,
  scrapeOptions: { formats },
});

// The credits of a crawl are reported once, by the poll that first sees the job's status. A page read never repeats
// them, so the summary counts each crawl's credits exactly once (D9).
const creditsOf = (c: CrawlCursor, body: z.output<typeof crawlStatus>) =>
  c.phase === 'poll' && body.creditsUsed !== undefined ? { credits_used: body.creditsUsed } : undefined;

// ---- the crawl flow (D3, D5, L1, L2) -----------------------------------------

// The flow: post once (not repeatable), poll until terminal, read result pages in order, then read the errors once.
const crawlRead = (s: Crawl, c: CrawlCursor, answer: Answer): Step => {
  if (c.phase === 'errors') {
    const e = crawlErrors.parse(answer.body);
    return {
      records: [],
      state: null,
      more: false,
      counters: { failed_pages: e.errors.length, robots_blocked: e.robotsBlocked.length }, // D3 step 5: not rows
    };
  }

  // D5: a job that can no longer be read clears its handle; the next run starts a new crawl.
  if (answer.status === 404) {
    return {
      records: [],
      state: null,
      more: false,
      failure: { class: 'job_expired', message: 'the crawl job can no longer be read; the next run starts a new crawl (P4.3 D5)' },
    };
  }

  const body = crawlStatus.parse(answer.body);
  if (body.status === 'failed' || body.status === 'cancelled') {
    return {
      records: [],
      state: null,
      more: false,
      counters: creditsOf(c, body),
      failure: { class: 'upstream', message: `the crawl ended as ${body.status}; partial results are not trusted (P4.3 D3)` },
    };
  }

  if (body.status === 'scraping') {
    if (c.phase === 'page') throw apiError('bad_response', 'results were read before the crawl ended (L2)');
    // D3: the pause starts at 5 s and doubles to the cap. The state changes only while below the cap, so polling
    // at the cap writes nothing to the state file.
    return {
      records: [],
      state: { ...c, wait_ms: Math.min(limits.poll_cap_ms, c.wait_ms * 2) },
      wait_ms: c.wait_ms,
      more: true,
    };
  }

  // Completed: this page's rows, then the next result page, or the errors read when there is none (D3 step 3).
  const records = body.data.map((p) => ({ row: pageRow(p), ref: p.metadata.sourceURL }));
  const counters = creditsOf(c, body);
  if (body.next) {
    // Every result page is requested with the bearer token. A link to another host is never followed (D3).
    if (new URL(body.next).origin !== new URL(s.base_url).origin) {
      throw apiError('bad_response', 'a result page link points away from the API host; it is not followed');
    }
    return { records, state: { phase: 'page', job: c.job, next: body.next }, more: true, counters };
  }
  return { records, state: { phase: 'errors', job: c.job }, more: true, counters };
};

// ---- the connector -----------------------------------------------------------

export const firecrawl: Connector<typeof settings> = {
  settings,
  state: cursor,
  version: 1,
  // P4.2 D2: a page keys on the source's own URL; a map row keys on the link it returned; an extracted company keys on
  // its name, which is the key of the `targets` table (P4.3 D6).
  key: (s) => (s.mode === 'map' ? ['url'] : s.mode === 'extract' ? ['company'] : ['source_url']),
  pace_ms: limits.pace_ms,

  // D5: `check` proves the key and the base address with the account's credit usage. B-4: not verified as free.
  probe: (s) => get(`${s.base_url}/team/credit-usage`),

  request(s, raw): Request {
    const c = cursor.parse(raw);
    switch (s.mode) {
      case 'map':
        if (c !== null) throw mismatch();
        return { method: 'POST', url: `${s.base_url}/map`, body: { url: s.url }, billable: true, repeatable: true };

      case 'scrape': {
        if (c !== null && c.phase !== 'scrape') throw mismatch();
        const url = urlAt(s.urls, scrapeStart(s, c));
        // A scrape that returns no document costs nothing, and a repeat costs at most one credit, so it is repeatable.
        return { method: 'POST', url: `${s.base_url}/scrape`, body: { url, formats: s.formats }, billable: true, repeatable: true };
      }

      case 'extract': {
        if (c !== null && c.phase !== 'scrape') throw mismatch();
        const url = urlAt(s.urls, scrapeStart(s, c));
        const json = { type: 'json', schema: COMPANY_LIST_SCHEMA, ...(s.prompt && { prompt: s.prompt }) };
        return { method: 'POST', url: `${s.base_url}/scrape`, body: { url, formats: [json] }, billable: true, repeatable: true };
      }

      case 'crawl': {
        // D3 step 1: the start is billable and not safe to repeat (B-1), so it is sent only without a saved handle.
        if (c === null) {
          return { method: 'POST', url: `${s.base_url}/crawl`, body: crawlBody(s), billable: true, repeatable: false };
        }
        if (c.phase === 'scrape') throw mismatch();
        if (c.phase === 'errors') return get(`${jobUrl(s, c.job)}/errors`);
        if (c.phase === 'poll') return get(jobUrl(s, c.job), [404]);
        return get(c.next, [404]); // a result page: the link the last answer gave
      }
    }
  },

  read(s, raw, answer): Step {
    const c = cursor.parse(raw);
    switch (s.mode) {
      case 'map': {
        const { links } = mapped.parse(answer.body);
        const records = links.map((l) => ({ row: compact({ url: l.url, title: l.title, description: l.description }), ref: l.url }));
        return { records, state: null, more: false };
      }

      case 'scrape': {
        const { data } = scraped.parse(answer.body);
        return afterPage(s, c, [{ row: pageRow(data), ref: data.metadata.sourceURL }]);
      }

      case 'extract': {
        const url = urlAt(s.urls, scrapeStart(s, c));
        const { data } = extracted.parse(answer.body);
        const items = data.json.companies;
        const include = s.include === undefined ? undefined : new RegExp(s.include, 'i');
        const kept = items.filter((i) => !include || include.test(`${i.company} ${i.one_liner ?? ''}`));
        const records = kept.map((i) => ({
          row: compact({ company: i.company, one_liner: i.one_liner, batch: i.batch, funding_stage: i.funding_stage }),
          ref: `${url} ${i.company}`, // where it came from, for the rejects file (P3.1 D3)
        }));
        return afterPage(s, c, records, { skipped_by_include: items.length - kept.length });
      }

      case 'crawl': {
        if (c === null) {
          const { id } = started.parse(answer.body);
          return { records: [], state: { phase: 'poll', job: id, wait_ms: limits.poll_start_ms }, more: true }; // checkpoint (D7)
        }
        if (c.phase === 'scrape') throw mismatch();
        return crawlRead(s, c, answer);
      }
    }
  },

  // P4.3 D4: the worst case for one run is every page the job can fetch, at one credit plus each format's extra credits.
  estimate(s) {
    const pages = s.mode === 'crawl' ? s.limit : s.mode === 'map' ? 1 : s.urls.length;
    const formats: Format[] = s.mode === 'extract' ? ['json'] : s.mode === 'map' ? [] : s.formats;
    const extra = formats.reduce((n, f) => n + (EXTRA_CREDITS[f] ?? 0), 0);
    return { worst_case_credits: pages * (1 + extra) };
  },
};

export const adapter = { name: 'firecrawl', connectors: { firecrawl } };
