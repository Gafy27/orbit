# What the Firecrawl v2 API gives a batch syncer

**Kind:** module
**Source:** official Firecrawl docs, https://docs.firecrawl.dev, retrieved 2026-12-01 (pages listed under Technical references); no local pin, no live call
**Concerns:** Phase 4 objective: pull records from an HTTP API and post them to Cosmos
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How do scrape, crawl and map work, how are results paged and expired, and what do they cost and limit?

## Answer in plain language

Firecrawl turns web pages into records. Scrape fetches one URL and answers in the same request. Map fetches no page content and returns the URLs of a site in one call. Crawl discovers a site's pages and scrapes each one, so it cannot answer at once: it returns a job id, and the caller polls that job. [S]

A crawl job reports `scraping` until it ends as `completed`, `failed` or `cancelled`. Its results come back in pages of at most 10 MB, and a `next` link leads to the following page. Results stay readable for 24 hours after the job completes. After that the API no longer returns them. [S]

Every page costs credits, and a crawl charges per page as pages finish. The default crawl limit is 10,000 pages. A crawl with no explicit `limit` therefore can spend up to 10,000 credits. Rate limits and concurrency limits depend on the plan. A caller learns of a limit from a 429 answer. [S]

## Why it matters for this project

Orbit is a run-once CLI with no listener. A crawl job outlives the process that started it, so Orbit must store the job id in its checkpoint and poll again after a crash. The 24-hour expiry and the per-page cost make a crash expensive: a lost job means paying again. These facts drive P4.3 D3 to D6. [I]

## How it works

Take a crawl of a docs site with a limit of 200 pages. The caller posts the start URL and the limit. Firecrawl answers with a job id. The caller polls the status URL until the status ends. Then it reads the first result page, which holds scraped pages with markdown and metadata, and follows `next` until no `next` is left. Pages Firecrawl could not scrape are not in the results. They sit in a separate errors list. [S]

Take a scrape. The caller posts one URL and receives the page in the answer. The answer has two status layers: the API status and `metadata.statusCode`, the status the site itself returned. A site's 404 still comes back as a document and still costs a credit. [S]

## Key findings and evidence

- **Endpoints.** The base is `https://api.firecrawl.dev/v2`. Scrape is `POST /scrape`. Crawl is `POST /crawl` with status at `GET /crawl/{id}`, errors at `GET /crawl/{id}/errors`, cancel at `DELETE /crawl/{id}`. Map is `POST /map`. Auth is `Authorization: Bearer fc-...`. (OpenAPI pages for each endpoint.) [S]
- **Crawl states.** `status` is one of `scraping`, `completed`, `failed`, `cancelled`. The endpoint reference lists only the first three; the crawl feature page lists all four. (`features/crawl`, section Reading the status counters.) [S]
- **Counters.** `total` counts completed plus in-flight pages and excludes failed pages. `completed == total` on a finished crawl does not prove every page succeeded. Failed pages appear only in the errors endpoint, which the docs say is not guaranteed complete. (`features/crawl`.) [S]
- **Paging.** Each response is capped at 10 MB. `next` points to the following page. `next` is also emitted whenever status is not `completed`, so its absence is not a loop exit on a failed or cancelled crawl. The documented read order is: poll until a terminal status, then follow `next` while the last page had data. (`features/crawl`, Paging through results.) [S]
- **Result order.** The `data` array is ordered by finish time, not discovery order. Results may vary between runs of one configuration. (`features/crawl`, When results vary.) [S]
- **Expiry.** Results are available for 24 hours after completion. `expiresAt` reports it. (`features/crawl`.) [S]
- **Scope controls.** `limit` (default 10,000), `maxDiscoveryDepth`, `includePaths`, `excludePaths`, `crawlEntireDomain`, `allowSubdomains`, `allowExternalLinks`, `sitemap` (`include`, `skip`, `only`), `ignoreQueryParameters`, `delay`, `maxConcurrency`, `scrapeOptions`, `webhook`. robots.txt is respected unless an Enterprise flag is set. (`features/crawl`, Configuration reference.) [S]
- **Credits.** Scrape and crawl cost 1 credit per page; map costs 1 credit per call whatever the URL count. JSON extraction adds 4 credits per page, PDF parsing 1 per PDF page, and several other formats add credits. Cached results still cost 1 credit. A scrape that returns no document costs 0. (`billing`; `features/map`; `features/scrape`, Caching and maxAge.) [S]
- **Pre-flight.** With an explicit `limit` the API checks the credits for that amount and may lower the limit to the balance. With no `limit` it checks 1 credit. It answers 402 when it refuses. (`billing`, Crawl pre-flight credit check.) [S]
- **Output formats.** `markdown`, `summary`, `html`, `rawHtml`, `rawBase64`, `screenshot`, `links`, `json`, `images`, `branding`, `product`, `audio`, `video`, `query`. Screenshot URLs expire after 24 hours. Audio and video URLs expire after 1 hour. (`features/scrape`, Scrape Formats.) [S]
- **Cache.** `maxAge` defaults to 2 days and is capped at 7 days. `maxAge` of 0 bypasses the cache. Change tracking bypasses the cache. (`features/scrape`, Caching and maxAge.) [S]
- **Change tracking.** Adding `changeTracking` with `markdown` returns `changeStatus` of `new`, `same`, `changed` or `removed`, compared with the last scrape of that exact URL by the team and tag. Snapshots live at Firecrawl and do not expire. The billing page does not price it. (`features/change-tracking`, `billing`.) [S]
- **Webhooks.** A crawl accepts a webhook with events `started`, `page`, `completed`, `failed`. The receiver must be an HTTPS endpoint that answers 2xx within 10 seconds. Failed deliveries retry at 1, 5 and 15 minutes, then stop. Each request carries `X-Firecrawl-Signature`, an HMAC-SHA256 of the raw body. (`webhooks/overview`, `webhooks/security`.) [S]
- **Rate limits per minute.** Free plan: scrape 10, map 10, crawl 2, crawl status 500. Hobby: 100, 100, 20, 5,000. Standard: 500, 500, 100, 25,000. Higher plans scale up. Concurrent browsers: Free 2, Hobby 5, Standard 25, Growth 50. Jobs beyond the ceiling queue, and queue time counts against the request `timeout`. (`rate-limits`.) [S]
- **Errors.** Bodies carry `success: false` and `error`, sometimes `code`, `details` and `jobId`. Retryable with backoff: 408, 429, 500, 502, 503, 504. Not retryable: 400, 401, 402, 403, 404, 409. A 429 carries `Retry-After` in seconds "when available". 504 on a long crawl means use the async endpoints. (`api-reference/errors`.) [S]
- **Active crawls.** `GET /crawl/active` lists the team's running crawls with `id`, `url` and `options`. Its schema lists `status` as required while its properties omit it. (`api-reference/endpoint/crawl-active`.) [S]
- **Credit check.** `GET /team/credit-usage` returns `remainingCredits`, `planCredits` and the billing period. (`api-reference/endpoint/credit-usage`.) [S]

## Limits and unknowns

Inspected: the pages under Technical references, as served on 2026-12-01. Not executed: no call was made, no key was used, and no response was recorded. Unresolved claims, each a blocker in the spec that depends on it:

- Whether `POST /crawl` accepts any idempotency key or dedupes a repeated request. The docs describe an `x-request-id` key only for the catalogued-tools call under `/scrape`. (P4.3 B-1.)
- Whether a poll that reads partial results while `status` is `scraping` returns a stable order, so `skip` could serve as a cursor. The design avoids it. (P4.3 B-2.)
- The status and body of a read after the 24-hour expiry. (P4.3 B-3.)
- Whether `GET /team/credit-usage` spends credits or counts against a rate limit. (P4.3 B-4.)
- Whether `GET /crawl/active` can find a job whose id Orbit lost, and what it costs. The schema is inconsistent about `status`. (P4.3 B-6.)
- Which of `metadata.sourceURL` and `metadata.url` is always present in crawl results, and what each holds after a redirect. The docs show both in different samples. (P4.3 B-5.)
- Whether every 429 carries `Retry-After`. (P4.1 B-1.)

## Research recommendation

**Recommendation:** adapt. Use polling, one job at a time, with the job id in the checkpoint. Drop webhooks and change tracking for v1.
**Considered:** webhooks, which need a public HTTPS receiver that Orbit does not have; change tracking, which keeps state at the vendor and has no documented price; reading partial results during a crawl, whose paging contract the docs do not state.
**Why / consequences:** polling needs no listener and keeps all state in the job's state file. A full re-crawl each run costs one credit per page every run. Cost control then rests on `limit` and the scheduler.
**Do not copy:** the SDK's wait-for-completion helper. It holds results in memory and hides the job id Orbit must checkpoint.

## Technical references

### Source documentation

Retrieved 2026-12-01 from https://docs.firecrawl.dev: `api-reference/endpoint/scrape`, `crawl-post`, `crawl-get`, `crawl-get-errors`, `crawl-delete`, `map`, `credit-usage`, `crawl-active`; `features/crawl`, `scrape`, `map`, `change-tracking`; `webhooks/overview`, `webhooks/security`; `billing`; `rate-limits`; `api-reference/errors`. Each is the `.md` form of the page.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `features/crawl`, sections Execution and result accounting, Paging through results | Terminal status, `next` and expiry rules behind P4.3 D3 |
| `billing`, Credit costs and Crawl pre-flight credit check | Spend rules behind P4.3 D4 |
| `api-reference/errors` | Retry classes behind P4.1 D3 |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `features/scrape`, Response metadata and status codes | Two status layers for row `status_code` |
| `rate-limits` | Plan limits when a 429 loop appears |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Agent, interact, search, extract, browser sandbox endpoints | Not part of the scrape, crawl and map scope |

### See also

- [NOTION_API_READING.md](NOTION_API_READING.md), the cursor-flow counterpart.
- [HTTP_API_SOURCE_COMPARISON.md](HTTP_API_SOURCE_COMPARISON.md), the side-by-side that feeds P4.1.
