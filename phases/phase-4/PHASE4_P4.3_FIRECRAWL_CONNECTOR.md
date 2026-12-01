# P4.3 Firecrawl connector: scrape, crawl and map into Cosmos

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q1 and Q2 open; blockers B-1 to B-6 open. D4 and D5 are proposals until Q1 and Q2 are answered.
Depends on: [P4.1](PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P4.2](PHASE4_P4.2_RECORD_MAPPING_AND_KEYS.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md).
Research: [Firecrawl reading](indexing/FIRECRAWL_API_READING.md).

## Design explained

The connector turns web pages into Cosmos rows through Firecrawl. A job picks one of three modes. Scrape fetches a fixed list of URLs. Crawl discovers and fetches the pages of a site. Map lists a site's URLs without their content. Each page or URL becomes one row keyed by its URL. [pass 1]

Crawl is the interesting mode because Firecrawl runs it as a remote job. Take a job `docs_site` with a start URL and a limit of 200 pages. Orbit posts the crawl once and saves the job id at once. It then polls the job until it ends. Then it reads the result pages 10 MB at a time, sends each as a batch, and saves the link to the next result page after each acknowledgement. If Orbit dies after the first result page, the next run polls the same job and reads on. It does not pay for a second crawl. [pass 1]

The design keeps cost visible. A crawl bills one credit per page, so every run that starts a crawl can spend up to the job's limit. The job therefore must set the limit ([D4](#d4--a-crawl-needs-an-explicit-limit)). A scheduler tick is a spend decision, and a rerun is a full crawl, because Firecrawl offers no filter for pages changed since a time. The cost is that Orbit does not detect unchanged pages. The gain is that Orbit keeps no state at Firecrawl and needs no listener. [pass 1]

## Context and scope

Contrast with [P4.4](PHASE4_P4.4_NOTION_CONNECTOR.md): Notion needs only a timestamp, and nothing runs remotely between its calls. Firecrawl crawl runs remotely, bills while it runs, and expires its results 24 hours after completion. The contract in [P4.1](PHASE4_P4.1_API_SOURCE_CONTRACT.md) hides both behind one cursor. Facts are in the [Firecrawl reading](indexing/FIRECRAWL_API_READING.md).

## Goals and non-goals

**Goals**

- **G1 —** A crash during or after a crawl resumes the same job instead of starting another. [pass 1]
- **G2 —** A run never spends more credits than the limit the job names. [pass 1]
- **G3 —** `orbit check` and `--dry-run` spend nothing (P4.1 D5). [pass 1]

**Non-goals**

- Webhooks. Orbit has no public HTTPS listener to receive them.
- Change tracking. Its snapshots live at Firecrawl and the billing page does not price it.
- Batch scrape, search, extract, agent and interact endpoints.
- Screenshot, audio, video and raw binary formats.
- Skipping unchanged pages. Cached results still cost a credit.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Firecrawl connector | Mode selection, crawl polling, result paging, page-to-row mapping, spend estimate | The P4.1 D2 contract | API client for pacing and retries |
| Crawl handle (in the cursor) | Job id, the next result link, a version | Opaque JSON saved after each acknowledgement | P1.3 state file |

## Decisions and rationale

### D1 — Three modes, one per job

A job sets `mode` to `crawl`, `scrape` or `map`. Crawl takes a start URL and Firecrawl's own scope options: `limit`, `maxDiscoveryDepth`, `includePaths`, `excludePaths`, `crawlEntireDomain`, `allowSubdomains`, `sitemap`, `ignoreQueryParameters`. Scrape takes a list of URLs. Map takes one URL. Orbit adds no scope options of its own. [pass 1]

### D2 — Auth, endpoint and version

The job names an environment variable that holds the API key, and the client sends it as a bearer token. The connector targets API version v2 at the hosted address. A job may override the address for a self-hosted Firecrawl. Self-hosted compatibility is not verified. A missing variable is a config error. [pass 1]

### D3 — Crawl is a job flow with a saved handle

The run proceeds in order:

1. Without a saved handle, post the crawl once. This request is billable and not safe to repeat. On success, yield an empty batch whose cursor holds the job id (P4.1 D7).
2. Poll the status endpoint. The poll starts at 5 seconds and doubles to a 30-second cap. Any rate-limit pause delays the next poll. Polls cost no credits.
3. On `completed`, read result pages in order. Each page is one batch. After its acknowledgement the cursor holds the page's `next` link. A page without `next` ends the crawl.
4. On `failed` or `cancelled`, read no results, clear the handle, and fail the run with class `upstream`. Partial results are not trusted, and the API may keep returning a `next` link on a failed crawl.
5. After the last page, read the errors endpoint once. Report the failed-page count and the robots-blocked count in the summary line. These pages are not rows and do not fail the run.
6. Clear the handle. The next run starts a new crawl.

The connector never reads results while the status is `scraping`, because the paging order during a running crawl is not documented (B-2). It waits for a terminal status with no time limit. A killed run resumes at step 2 from the saved handle. [pass 1]

### D4 — A crawl needs an explicit limit

A crawl job without `limit` is a config error. `orbit check` prints the worst-case spend for one run: the limit times one credit plus the extra credits of the chosen formats. Firecrawl's own default of 10,000 pages is never used silently. Gate Q1 is open. [pass 1]

### D5 — An expired handle fails and clears

If the saved job can no longer be read (B-3), the run fails with class `job_expired` and clears the handle. The next scheduled run starts a new crawl. That spends no more than the one crawl per tick the job already budgets. The lost crawl's credits are not recovered. Gate Q2 is open. [pass 1]

### D6 — Scrape and map

**Scrape.** The connector scrapes the configured URLs one at a time. A scrape is billable and safe to repeat, because a scrape that returns no document costs nothing and a duplicate costs at most one credit. The cursor holds a hash of the URL list and the count of URLs done. A changed list restarts from the first URL. A failure that retrying cannot fix, such as an invalid URL or an unsupported site, is a rejected record keyed by the URL (P3.1 D3). A page the site answered with a 404 or 403 is still a document and becomes a row with its `status_code`, so a removed page shows up as a changed row. [pass 1]

**Map.** One call returns the site's links, up to the call's limit. Map costs one credit per call. The cursor is empty. A crash repeats the call and resends every row, which the upsert absorbs. [pass 1]

### D7 — Formats

The `formats` list is explicit, and its default is markdown only.

| Format | Allowed | Reason |
|--------|---------|--------|
| `markdown`, `html`, `rawHtml`, `links`, `summary` | Yes | Plain text or links, stable |
| `json` | Yes | Adds 4 credits per page, and `orbit check` prints it |
| `screenshot`, `audio`, `video` | No | The returned URL expires in 1 to 24 hours |
| `rawBase64`, `images`, `branding`, `product`, `query`, `changeTracking` | No in v1 | Binary, vendor state, or extra cost not needed here |

[pass 1]

### D8 — Rows and the reference column set

The operator creates the table. The connector emits these fields. Optional fields appear only when their format was requested. Missing fields are not padded (P2.3 D3).

| Column | Meaning | Source |
|--------|---------|--------|
| `source_url` | Key (P4.2 D2) | `metadata.sourceURL` |
| `title`, `description`, `language` | Page metadata | `metadata` fields |
| `status_code` | The site's own status | `metadata.statusCode` |
| `markdown` | Page text | `markdown` |
| `content_hash` | SHA-256 of the markdown, so consumers can see a change | Computed by Orbit (P4.2 D5) |
| `html`, `links` | Optional | `html`, `links` |

In map mode the columns are `url`, `title` and `description`, with `url` as key. A row over the byte limit is rejected (P4.2 D7), which matters for long markdown. [pass 1]

### D9 — Errors and limits

Rate limits come per plan per minute, with a concurrency ceiling. The connector declares no minimum gap and relies on 429 answers and `Retry-After` (P4.1 D3).

| Answer | Class and action |
|--------|------------------|
| 401 | `auth`, fail |
| 402 | `quota`, fail; the crawl may also stop on its own |
| 403 on a scrape of one URL | Rejected record for that URL |
| 408, 500, 502, 503, 504 on scrape or map | Repeat per P4.1 D3 |
| 408, 5xx, timeout on crawl start | `outcome_unknown`, fail (P4.1 L2) |
| 429 | Pause and repeat (P4.1 D3) |
| Crawl `failed` or `cancelled` | `upstream`, clear handle |
| Crawl `completed` with `completed == total` | Not proof that every page succeeded; the errors endpoint is read (D3 step 5) |

The summary line gains `credits_used` from the crawl status. Scrape and map report no credit field in the pages read. [pass 1]

## Invariants

- **L1 —** The saved crawl handle is written before any poll of that job. [pass 1]
- **L2 —** A run reads results only from a job whose status is terminal and `completed`. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q1 | Require an explicit `limit` (proposed) or accept Firecrawl's default of 10,000 pages | Owner has not picked | D4 | Owner gate: A require it, a config mistake cannot spend 10,000 credits; B default, simpler config, a first run can spend 10,000 credits |
| Q2 | On an expired handle, fail and clear so the next tick starts a new crawl (proposed) or restart a crawl in the same run | Owner has not picked | D5 | Owner gate: A fail and clear, one crawl per tick; B restart at once, two crawls in one tick |
| B-1 | A crash between the crawl post and the state write loses the job id and orphans a billing job | The docs show no idempotency key for `POST /crawl` | D3, G1 | A live check of crawl-start behavior; `GET /crawl/active` could find the job but could also adopt another crawl of the same URL (B-6) |
| B-2 | Result order and `next` links are stable while a crawl is `scraping` | Docs say results are ordered by finish time and do not promise paging stability | D3 | A recorded run, or a docs statement; the design avoids it |
| B-3 | The status and body of a read after the 24-hour expiry | Not documented | D5 | One live read of an old job id |
| B-4 | `GET /team/credit-usage` costs no credits and has its own rate limit | Not documented | `orbit check` use | A live call, or leave it out of `check` |
| B-5 | `metadata.sourceURL` is present in every crawl, scrape and map result | Samples show `sourceURL` and `url` in different places | D8, P4.2 D2 | A recorded result of each mode |
| B-6 | `GET /crawl/active` shape and cost | Its schema lists `status` as required but omits it | B-1 mitigation | A live call |

## Relevant cross-cutting concerns

**Cost.** Each run that starts a crawl can spend up to the limit. The scheduler's interval is the spend interval. Orbit has no spend cap across runs.
**Trust.** Crawled page text is untrusted content. Orbit stores it as data and never acts on it.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D9, L1–L2, Q1, Q2, B-1 to B-6 | First pass: Firecrawl modes, crawl job flow with a saved handle, spend rules | D3: webhooks, which need a public receiver. D3: reading results while the crawl runs, with no documented paging contract. D3: SDK wait-for-completion, which hides the job id. D4: Firecrawl's default limit. D6: change tracking to skip unchanged pages, with vendor-side state and no documented price. D7: expiring-URL formats, which die before downstream use | owner, t437u (Firecrawl named); D1–D9 proposed by designer, not reviewed; Q1, Q2 open |
