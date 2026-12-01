# P4.4 Notion connector: data source pages into Cosmos

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gates Q3 and Q4 open; blockers B-1 to B-7 open. D4 and D7 are proposals until Q3 and Q4 are answered.
Depends on: [P4.1](PHASE4_P4.1_API_SOURCE_CONTRACT.md), [P4.2](PHASE4_P4.2_RECORD_MAPPING_AND_KEYS.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md).
Research: [Notion reading](indexing/NOTION_API_READING.md).

## Design explained

The connector copies the rows of one Notion data source into one Cosmos table. A Notion database holds data sources, and a data source holds pages, which are its rows. The job names the data source, the token's environment variable, and the properties to copy with the Cosmos column each goes to. The page id is the key. [pass 1]

Take a data source of tasks. On the first run the connector queries all pages, oldest edit first, 100 at a time, asking for only the mapped properties. After Cosmos acknowledges a batch, Orbit saves the edit time of the batch's last page. The next run asks only for pages edited on or after that time. Pages edited in the boundary minute come back again, and the upsert overwrites them with identical values. Nothing else is stored: Notion's own paging cursors are used inside one run and then dropped. [pass 1]

The design relies on three Notion rules. A query returns at most 10,000 results and then reports `incomplete` while `has_more` is false, so Orbit restarts the query from its saved time instead of trusting `has_more` ([D3](#d3--a-timestamp-watermark-the-run-windows-itself)). Version `2026-12-01` returns only the title unless the caller names the properties, so Orbit always names them ([D2](#d2--pinned-version-explicit-property-list)). The query endpoint allows about 3 requests per second, so Orbit spaces every request ([D5](#d5--pacing-and-retries)). The cost is one extra request per page when the job asks for body text ([D4](#d4--page-body-text-is-optional)). [pass 1]

## Context and scope

Contrast with [P4.3](PHASE4_P4.3_FIRECRAWL_CONNECTOR.md): nothing runs at Notion between calls, so there is no job handle and no expiry, and a repeated query costs only requests. Orbit authenticates with an internal connection token. The data source must be shared with that connection. Facts are in the [Notion reading](indexing/NOTION_API_READING.md).

## Goals and non-goals

**Goals**

- **G1 —** After the first run, a run reads only pages edited since the last acknowledged edit time. [pass 1]
- **G2 —** A data source larger than one query's 10,000-result cap is read completely, or the run fails with a clear class. [pass 1]
- **G3 —** The run stays under Notion's rate limits without a per-job setting. [pass 1]

**Non-goals**

- Webhooks. Orbit has no public HTTPS listener to receive them.
- OAuth integrations and token refresh. Orbit takes a static token.
- Writing to Notion.
- Reading databases that hold several data sources as one. A job reads one data source.
- People, files, rollup, verification, button and place properties.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Notion connector | Query construction, windowing, property-to-value conversion, body fetch | The P4.1 D2 contract | API client for pacing and retries |
| Watermark (in the cursor) | A version and the last acknowledged edit time | Opaque JSON saved after each acknowledgement | P1.3 state file |

## Decisions and rationale

### D1 — One data source per job, token by reference

A job names a `data_source_id` and an environment variable for the token. It does not name a database id, because query takes the data source id since version `2025-09-03`. The operator copies the id from Notion. A job lists the properties to copy as pairs of Notion property name and Cosmos column. Only listed properties are requested. Unknown keys are config errors. [pass 1]

### D2 — Pinned version, explicit property list

The connector sends `Notion-Version: 2026-12-01` on every request. The version is a constant of the connector, and changing it is a design change. Every query sends `filter_properties` with the ids of the mapped properties, so the answer is the same on the previous version. Page body requests send `markdown_version=v2`. Page size is 100. Unknown fields in answers are ignored. [pass 1]

### D3 — A timestamp watermark; the run windows itself

The cursor holds a version and one value, the watermark: the `last_edited_time` of the last page in the last acknowledged batch.

- **Query.** Pages are sorted by `last_edited_time`, oldest first. Every query after the first filters on `last_edited_time` on or after the watermark. The filter is never strictly after, because the stored time may be rounded and several pages may share it (B-1). The rows resent at the boundary are harmless because every target is an upsert table (P4.2 D4).
- **Run bound.** Each run adds a filter on or before the host time at run start. This bounds a run on a data source that is edited constantly. The watermark comes only from Notion's timestamps. Host clock skew can shorten or lengthen a run but cannot skip a page.
- **Paging.** Orbit follows `next_cursor` within one run and never stores it, as the API advises. After a crash the run starts a new query from the watermark.
- **Result cap.** A response page marked `incomplete` with `query_result_limit_reached` ends that query. The run then starts a new query from the current watermark. If a new window ends where it started, because more than 10,000 pages share one timestamp, the run fails with class `stuck`.
- **First run.** With no watermark the query has no lower bound and reads everything.

This differs from Notion's own large-source recipe, which windows on `created_time`. That recipe suits a full export. It cannot find edited pages. Ascending order by edit time makes a page edited during the run move later in the order, so it is read again and never missed. The docs do not promise a consistent cursor chain during edits (B-5), which is why the watermark is the only state. [pass 1]

### D4 — Page body text is optional

By default a job copies properties only. A job may set `content` to `markdown`. The connector then reads each emitted page's body with the page markdown endpoint, one request per page, in order, before it yields the batch. The row gains `content_md` and `content_truncated`. A body with unknown blocks or truncation sets `content_truncated` to true. The connector does not follow `unknown_block_ids`. A body that cannot be read (404 or 403) makes the row a rejected record with reason `content_unreadable` (P3.1 D3). Gate Q3 is open. [pass 1]

The block children endpoint is not used. It returns one level per call and needs a recursive walk through every block with children, so a page costs one request per nested level and per hundred blocks.

### D5 — Pacing and retries

The connector declares a minimum gap of 350 milliseconds between any two requests, about 3 requests per second. The API client adds the pauses of P4.1 D3. The connector does not read the workspace plan, so it keeps this gap even where the plan allows 10 requests per second. A job has no setting for it. [pass 1]

| Answer | Class and action |
|--------|------------------|
| 401 `unauthorized` | `auth`, fail |
| 403 `restricted_resource` | `forbidden`, fail; the connection may lack read content capability |
| 404 `object_not_found` on the data source | `forbidden`, fail; the message says to share the data source with the connection |
| 400 `validation_error`, `invalid_request` | `bad_response`, fail; the connector built a bad request |
| 429 `rate_limited` | Pause and repeat (P4.1 D3); reason `public_api_request_blocked` fails with class `forbidden` |
| 529 `service_overload` | Pause and repeat |
| 500, 502, 503, 504 on query or page body read | Repeat per P4.1 D3 |

The query and the page body read are marked free and safe to repeat, because both only read. Notion's guidance allows retrying 5xx only for idempotent requests, and a read is one. [pass 1]

### D6 — Property types and values

A listed property must exist in the data source and have a supported type. `orbit check` and the start of a run read the data source schema once. A missing or unsupported property fails with class `config`.

| Notion type | Cosmos value |
|-------------|--------------|
| `title`, `rich_text` | Plain text, parts joined |
| `number` | Number |
| `select`, `status` | The option's name as text |
| `multi_select` | Array of option names |
| `date` | The start as the API's ISO 8601 text; the end is not copied |
| `checkbox` | Boolean |
| `url`, `email`, `phone_number` | Text |
| `relation` | Array of page ids; a value with `has_more` true makes the row a rejected record `property_truncated` |
| `formula` | The result when its type is string, number, boolean or date; otherwise absent |
| `created_time`, `last_edited_time`, `unique_id` | The API's value as text or number |

People, files, rollup, verification, button and place properties are refused. Created-by and last-edited-by are refused. A people value may omit entries beyond 25 without a flag, so copying it could lose data silently. [pass 1]

### D7 — Rows, keys and trashed pages

The key is `page_id` (P4.2 D2). Every row also carries `last_edited_time`. The page `url` is not copied, because Notion may change its link format and a replay would then change stored values. Trashed pages are not read by default. Gate Q4 asks whether to read them with a trash column so that removal becomes visible (P4.2 D6). [pass 1]

## Invariants

- **L1 —** The saved watermark equals the `last_edited_time` of a page whose batch Cosmos acknowledged. [pass 1]
- **L2 —** No Notion paging cursor is written to the state file. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q3 | Properties only, with optional markdown body (proposed), or also a block tree | Owner has not picked | D4 | Owner gate: A properties only, cheapest; B plus markdown body, one request per page, unsupported blocks appear as unknown tags; C also block tree, a request per nested level |
| Q4 | Skip trashed pages (proposed default) or read them and add a trash column | Owner has not picked; needs B-4 | D7, P4.2 D6 | Owner gate: A skip, a trashed page stays live in Cosmos; B read with a trash column, removal becomes visible, only if B-4 holds |
| B-1 | `last_edited_time` is stored to the minute | Only `created_time` is documented to the minute | D3 | A recorded page, or a docs statement |
| B-2 | A body edit changes the page's `last_edited_time` | The pages read do not say | D3, D4 | A live edit of a body, or a docs statement |
| B-3 | The timestamp filter accepts a full date-time | Every documented example is a date | D3 watermark and run bound | One live query with a date-time |
| B-4 | The trash flag is `in_trash` or `is_archived`; `archive_status: all` returns trashed pages; trashing changes `last_edited_time` | The page and query docs name different fields | Q4, D7 | One live trash of a test page |
| B-5 | Cursor chains stay consistent while pages are edited during a run | Docs are silent | D3 | A live test, or accept re-read through the watermark |
| B-6 | The page markdown endpoint has its own rate-limit class | Not documented | D5 | A live burst, or the request-limits page |
| B-7 | Plain text of rich text with more than 25 mentions is complete | The docs call 25 a mention limit | D6 | A recorded page with many mentions |

## Relevant cross-cutting concerns

**Trust.** Page text and property values are untrusted content. Orbit stores them as data.
**Access.** The token reads only what is shared with its connection. A page not shared reads as not found.
**Version.** The pinned version moves only by a design change, so a Notion release cannot change row shapes silently.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D7, L1–L2, Q3, Q4, B-1 to B-7 | First pass: Notion data source connector with a timestamp watermark | D3: storing `next_cursor` between runs, which the docs discourage. D3: `created_time` windows, which cannot find edited pages. D3: webhooks, which need a public receiver. D4: block children walk, a request per nested level. D5: reading the workspace plan to raise the pace, an extra call and a knob. D1: OAuth, which needs a consent flow and token refresh state | owner, t438u (Notion named); D1–D7 proposed by designer, not reviewed; Q3, Q4 open |
