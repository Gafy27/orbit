# What the Notion API gives a batch syncer

**Kind:** module
**Source:** official Notion developer docs, https://developers.notion.com, retrieved 2026-12-01 (pages listed under Technical references); no local pin, no live call
**Concerns:** Phase 4 objective: pull records from an HTTP API and post them to Cosmos
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How does Orbit read the rows and body text of a Notion database, find only what changed, and stay inside the rate limits?

## Answer in plain language

A Notion database holds data sources, and a data source holds pages, which are its rows. Orbit reads rows with one call: query a data source. The call takes a filter, a sort, a page size of up to 100, and a cursor. It answers with a page of rows and a `next_cursor` while more remain. [S]

To find only changed rows, Orbit filters on the page timestamp `last_edited_time` and sorts by it, oldest first. One query returns at most 10,000 results. A query that reaches the cap says so in a `request_status` field and sets `has_more` to false, so a loop that trusts `has_more` stops early without an error. [S]

Calls need a token, a `Notion-Version` header, and a database shared with the connection. The version `2026-12-01` returns only the title property in lists unless the caller names the properties to return. Rate limits are per connection and per workspace, and a 429 carries `Retry-After`. [S]

## Why it matters for this project

Notion's flow needs no state beyond a timestamp. The cap and the minute-level timestamps decide how Orbit windows a large first read. The property-list rule means a connector that omits `filter_properties` would silently sync titles only. The rate limit of about 3 requests per second sets the pace for reading page bodies, one request per page. These facts drive P4.4 D2 to D5. [I]

## How it works

Take a data source of tasks with a Status property. The first run queries with no filter, sorted by `last_edited_time` ascending, asking for the title and Status. Each answer holds up to 100 pages. After Cosmos acknowledges a batch, Orbit keeps the last page's `last_edited_time`. The next run filters on `last_edited_time` on or after that value, so only edited pages come back. Cursors are used inside one run and not saved. [I]

## Key findings and evidence

- **Query endpoint.** `POST /v1/data_sources/{data_source_id}/query`. Body fields include `filter`, `sorts`, `start_cursor`, `page_size`, `archive_status` (`active` default, `archived`, `all`) and `result_type`. `filter_properties` goes in the query string, once per property, by name or id. (`reference/query-a-data-source`.) [S]
- **Databases and data sources.** Since version `2025-09-03` a database can hold several data sources, and query moved from the database id to the data source id. Retrieve a database lists its data sources. Retrieve a data source returns property definitions. (`guides/get-started/upgrade-guide-2025-09-03`, `reference/retrieve-a-data-source`.) [S]
- **Result cap.** One query returns at most 10,000 results, per query rather than per data source. At the cap `has_more` is false and every response page carries `request_status.type` of `incomplete` with reason `query_result_limit_reached`. (`reference/query-a-data-source`, Pagination limit; `guides/data-apis/query-large-data-sources`.) [S]
- **Windowing.** The large-source guide partitions by `created_time` ascending and restarts from the last row's time, de-duplicating by id. It states that `created_time` is stored to the minute, so more than 10,000 rows in one minute cannot be windowed by time alone. It advises `created_time` over `last_edited_time` for full exports because edits move rows between windows. (`guides/data-apis/query-large-data-sources`.) [S]
- **Incremental advice.** The query page suggests a `last_edited_time` filter to fetch recently changed pages, and webhooks to avoid polling. (`reference/query-a-data-source`.) [S]
- **Timestamp filter.** The timestamp filter, with `timestamp` set to `last_edited_time`, takes a date condition with `on_or_after` and `on_or_before`. The condition's documented values are ISO 8601 dates or relative dates. A property name must not be sent with it. (`reference/filter-data-source-entries`, Timestamp and Date.) [S]
- **Sort.** Sorts take a property or a page timestamp. With no sort, order is not guaranteed. (`reference/query-a-data-source`, Sorting.) [S]
- **Pagination.** `start_cursor` and `next_cursor`, `page_size` 1 to 100 (default 100), `has_more`. A page can hold fewer items than requested while more remain. Cursors are opaque: "do not parse, validate, or store cursors beyond passing them back". (`reference/pagination`, `reference/versioning`.) [S]
- **Version header.** `Notion-Version` is required on every request. The docs name `2026-12-01` as the latest. On it, Search and Query return only the title in `properties` unless `filter_properties` is passed. On `2026-03-11` and older every property is returned. (`reference/versioning`, `guides/get-started/upgrade-guide-2026-12-01`.) [S]
- **Rate limits.** Per connection: 600 requests per minute on Business and Enterprise, 180 on other plans. Querying a data source has its own limit of about 3 requests per second per connection. A separate per-workspace limit is shared by all connections, and its `Retry-After` can exceed a minute. 429 bodies carry `rate_limited` and `additional_data.rate_limit_reason`. A reason of `public_api_request_blocked` is not retryable. 529 `service_overload` is retried like 429. (`reference/request-limits`.) [S]
- **Retry guidance.** Retry 429 and 529, and 500, 502, 503, 504 only for idempotent requests such as GET or DELETE unless the caller has its own idempotency protection. Use `Retry-After` in whole seconds, then exponential backoff with jitter, with a retry limit. (`reference/request-limits`.) [S]
- **Errors.** Codes include `unauthorized` (401), `restricted_resource` (403), `object_not_found` (404, also when the resource is not shared with the connection), `validation_error` (400), `conflict_error` (409), `rate_limited` (429), `internal_server_error` (500), `bad_gateway` (502), `service_unavailable` (503), `gateway_timeout` (504), `service_overload` (529). (`reference/status-codes`.) [S]
- **Auth.** An internal connection has a static API token sent as `Authorization: Bearer`. The page must be shared with the connection, or calls fail. Personal access tokens use the same header and act as their user. OAuth integrations need a user consent flow. (`guides/get-started/authorization`.) [S]
- **Block children.** `GET /v1/blocks/{block_id}/children` returns one level, paginated. A block with `has_children` true needs another call, so a full page body takes a recursive walk. Each block carries `last_edited_time`. (`reference/get-block-children`, `guides/data-apis/working-with-page-content`.) [S]
- **Page as markdown.** `GET /v1/pages/{page_id}/markdown` returns the whole body as markdown. `markdown_version=v2` is the default on `2026-12-01`, and `v1` returns 400 there. Unsupported blocks (bookmarks, embeds, link previews) and blocks beyond about 20,000, or not shared, appear as unknown tags, with `truncated` true and `unknown_block_ids`. (`reference/retrieve-page-markdown`.) [S]
- **Webhooks.** Notion sends events to a public HTTPS endpoint after a subscription is verified. Localhost is unreachable. Aggregated events can lag a minute or two. (`reference/webhooks`.) [S]
- **Trash.** The page object documents `in_trash` and says `archived` was removed on `2026-03-11`. The query page documents `archive_status` and a page field `is_archived`. (`reference/page`, `reference/query-a-data-source`.) [S]
- **Page properties.** `properties` holds one typed value per property. Relation, rollup and people values with more than 25 items need the page-property endpoint. (`guides/get-started/upgrade-guide-2026-12-01`, `reference/property-value-object`.) [S]

## Limits and unknowns

Inspected: the pages under Technical references, as served on 2026-12-01. Not executed: no call was made and no token was used. Unresolved claims, each a blocker in the spec that depends on it:

- Granularity of `last_edited_time`. Only `created_time` is documented as stored to the minute. (P4.4 B-1.)
- Whether a body edit changes the page's `last_edited_time`. The docs read here do not say. (P4.4 B-2.)
- Whether the timestamp filter accepts a full date-time or only a date. Every documented example is a date. (P4.4 B-3.)
- Which field marks a trashed page, `in_trash` or `is_archived`, whether `archive_status: all` returns trashed pages, and whether trashing changes `last_edited_time`. (P4.4 B-4.)
- Whether a cursor chain stays consistent while pages are edited during a run. The docs are silent. (P4.4 B-5.)
- The rate-limit class of the page markdown endpoint. (P4.4 B-6.)

## Research recommendation

**Recommendation:** adapt. Poll the data source with a `last_edited_time` filter, ascending, saving only a timestamp. Pin the version and send `filter_properties` explicitly. Do not use webhooks.
**Considered:** webhooks, which need a public receiver; `created_time` windows, which suit full exports but cannot find edited rows; storing `next_cursor` between runs, which the docs discourage.
**Why / consequences:** a timestamp watermark survives any cursor format change and needs no extra state. Overlap on the boundary minute is harmless because Cosmos upserts. The cost is that a body edit may be missed if B-2 fails.
**Do not copy:** the JavaScript SDK's retry rule for POST, which never retries 500 and 503 on POST. A query is a read, so the connector may retry it.

## Technical references

### Source documentation

Retrieved 2026-12-01 from https://developers.notion.com, `.md` form of each page: `reference/query-a-data-source`, `filter-data-source-entries`, `pagination`, `versioning`, `request-limits`, `status-codes`, `retrieve-a-data-source`, `get-block-children`, `retrieve-page-markdown`, `page`, `webhooks`, `property-value-object`; `guides/get-started/authorization`, `upgrade-guide-2025-09-03`, `upgrade-guide-2026-12-01`; `guides/data-apis/query-large-data-sources`, `working-with-page-content`.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `reference/query-a-data-source`, Pagination limit | The 10,000 cap behind P4.4 D3 |
| `guides/get-started/upgrade-guide-2026-12-01`, Request only the page properties you read | The `filter_properties` rule behind P4.4 D2 |
| `reference/request-limits` | Pace and retry rules behind P4.4 D5 |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `reference/filter-data-source-entries`, Timestamp | Filter shape for the watermark |
| `reference/retrieve-page-markdown` | Body text mode in P4.4 D4 |
| `reference/status-codes` | Error classes in P4.4 D6 |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| OAuth, MCP, comments, file uploads, create and update endpoints | Orbit reads with a token and never writes to Notion |

### See also

- [FIRECRAWL_API_READING.md](FIRECRAWL_API_READING.md), the job-flow counterpart.
- [HTTP_API_SOURCE_COMPARISON.md](HTTP_API_SOURCE_COMPARISON.md), the side-by-side that feeds P4.1.
