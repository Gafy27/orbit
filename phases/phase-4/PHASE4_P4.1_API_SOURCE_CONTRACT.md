# P4.1 API source contract: one connector shape for HTTP APIs

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Blocker B-1 open.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_CORE_ARCHITECTURE_CONFIG_CLI.md) (`Source` interface, secrets, exit codes), [P1.2](../phase-1/PHASE1_P1.2_COSMOS_SINK.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md).
Research: [HTTP API source comparison](indexing/HTTP_API_SOURCE_COMPARISON.md), [Firecrawl reading](indexing/FIRECRAWL_API_READING.md), [Notion reading](indexing/NOTION_API_READING.md).

## Design explained

Orbit reads Postgres and S3 today. This unit adds a third kind of source, an HTTP API. A job names a connector, a reference to a secret, and the connector's own settings. Orbit pulls records in bounded batches and posts them to Cosmos like any other source. The runner, the Cosmos client and the state file do not change. [pass 1]

Take a Notion job named `tasks`. The config names a data source, the environment variable that holds the token, and the properties to copy. On a run the Notion connector asks for pages edited since the saved timestamp, oldest first, 100 at a time. The shared API client spaces the requests, obeys `Retry-After`, and keeps the token out of logs. Each answer becomes one batch. After Cosmos acknowledges the batch, Orbit saves the new timestamp. [pass 1]

Take a Firecrawl job named `docs_site`. The Firecrawl connector starts one crawl, and Orbit saves the job id at once. It polls until the crawl ends, then reads the result pages in order. Each result page becomes one batch, and Orbit saves the link to the next page after each acknowledgement. A crash after the job started resumes the same job instead of paying for a second crawl. [pass 1]

The design splits the work in two. A shared API client owns what every API repeats: the auth header, request pacing, retries, timeouts and redaction ([D3](#d3--one-shared-api-client)). Each connector owns what differs: which request comes next, how results become records, and what the checkpoint holds ([D2](#d2--the-connector-contract)). The cost is that a new API means new code. The gain is that the two flows with different shapes, a timestamp cursor and a job handle, fit behind one small contract ([D4](#d4--the-cursor-holds-resume-state-only)). [pass 1]

## Context and scope

Phase 1 fixes the seam: a source yields batches of rows plus an opaque cursor, and the runner saves the cursor after the batch is acknowledged (P1.1 D1, P1.3 D2). Phase 4 adds implementations of that seam and a client library behind it. Cosmos facts are in the [Cosmos note](indexing/COSMOS_FOR_API_SOURCES.md). Record mapping and keys are [P4.2](PHASE4_P4.2_RECORD_MAPPING_AND_KEYS.md). The two connectors are [P4.3](PHASE4_P4.3_FIRECRAWL_CONNECTOR.md) and [P4.4](PHASE4_P4.4_NOTION_CONNECTOR.md).

## Goals and non-goals

**Goals**

- **G1 —** Adding an API as a source needs one new connector and no change to the runner, the sink or the state file. [pass 1]
- **G2 —** A secret never appears in config, state, logs or error messages. [pass 1]
- **G3 —** A run stays inside each API's rate and cost limits without per-job tuning. [pass 1]
- **G4 —** A crash resumes without repeating work that costs money, where the API allows it. [pass 1]

**Non-goals**

- A generic connector configured by request templates or JSONPath.
- Connectors loaded at run time as plugins.
- Webhook receivers. Orbit has no listener and no daemon (P1.1).
- OAuth consent flows and token refresh.
- Writing back to the API, or any reverse sync.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| API source | The batch cut, empty-batch checkpoints, the choice of connector by name | Looks like any `Source` (P1.1 D1) | Connector and API client |
| API client | Auth header, pacing, retries, timeouts, redaction, error classes | One call that returns an answer or a classed failure | Secret reference |
| Connector | Request planning, paging or job flow, record extraction, cursor content | The contract in D2 | API client |
| Mapper (P2.3, P4.2) | Renames, value typing, key check | Rows grouped by exact field set | Connector's declared key |
| Runner, sink, state (Phase 1) | Posting, retries to Cosmos, checkpoints | Unchanged | API source |

## Decisions and rationale

### D1 — One `api` source type; connectors are compiled in

A job's source type `api` names exactly one connector, such as `firecrawl` or `notion`. Connectors live in the Orbit code base and ship with it. Unknown connector names are a config error with exit code 2. Config keys the connector does not declare are errors (P1.1 D2). [pass 1]

### D2 — The connector contract

A connector is a module that answers six questions. The API source and the API client rely on nothing else.

| Duty | The connector decides | The caller relies on |
|------|-----------------------|----------------------|
| Secrets | Which secret references it needs, by name only | The config holds environment variable names, never values (P1.1 D3) |
| Next request | The next request for a given cursor, or that the source is drained | Each request is marked billable or free, and safe to repeat or not |
| Interpretation | How an answer becomes records, the next cursor, and an optional wait hint | A record is a flat set of named values (P4.2 D3) |
| Errors | The class of any non-success answer, from the class table in D6 | Only classed failures reach the runner |
| Identity | The key columns of its records | P4.2 D2 checks them against the table's declared key |
| Cursor | The content and the version of its cursor | The cursor is opaque JSON (D4) |

[pass 1]

### D3 — One shared API client

The client sends one request at a time. It adds the auth header, and it applies a minimum gap between requests that the connector declares. It never logs a secret, an auth header, or a URL query string. [pass 1]

Retries follow this table. The client computes waits; no job sets them.

| Condition | Action |
|-----------|--------|
| 429 or 529 with `Retry-After` | Pause the whole job for that many seconds plus jitter, then repeat. Does not use a try. |
| 429 or 529 with no header | Back off from 1 second to a 30-second cap with full jitter, then repeat. |
| Total pause on one request past 10 minutes | Fail with class `rate_limited`. |
| 5xx, timeout or network error, request safe to repeat | Repeat with back-off, up to 5 tries, then fail with class `upstream`. |
| 5xx, timeout or network error, request not safe to repeat | Fail at once with class `outcome_unknown`. |
| 400, 401, 402, 403, 404 | Fail at once with the class the connector gives. |

The 10-minute cap and the 5 tries are proposed values to revisit once a live probe exists. A pause on 429 holds back later requests too, as Notion's guidance advises. [pass 1]

### D4 — The cursor holds resume state only

The cursor is JSON owned by the connector. It holds a version number and what the connector needs to resume: a timestamp for a cursor flow, a job handle for a job flow. It never holds record bodies, secrets, or a vendor cursor the vendor says not to keep. A cursor with an unknown version means start from the beginning, which is safe because every target is replay-safe (P1.2 D1). [pass 1]

The two flows differ as follows. The full comparison is in the [comparison note](indexing/HTTP_API_SOURCE_COMPARISON.md).

| Aspect | Cursor flow (Notion) | Job flow (Firecrawl crawl) |
|--------|----------------------|----------------------------|
| Checkpoint holds | Last acknowledged timestamp | Job id and next-page link |
| Crash recovery | New query from the timestamp | Poll the same job |
| Repeat cost | Requests only | Credits |
| Expires | Nothing stored | Job results after 24 hours |

### D5 — No billable request in `check` or `--dry-run`

A connector marks each request billable or free. `orbit check` and `orbit run --dry-run` send only free requests, so they validate the config and the credentials without spending anything. A dry run of a billable connector reports the request it would send and what it would cost. This amends [P3.1 D2](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md). [pass 1]

### D6 — Failure classes and exit codes

Every failure carries one class in the final log line. Exit codes stay those of P1.1 D5.

| Class | Meaning | Exit |
|-------|---------|------|
| `config` | Missing environment variable, unknown key, unknown connector, or a mapped field the API's own schema does not have | 2 |
| `auth` | The API refused the credential (401) | 1 |
| `forbidden` | The credential lacks access to the resource (403, or 404 where the API hides it) | 1 |
| `quota` | The account is out of credits or allowance (402) | 1 |
| `rate_limited` | Pauses on one request passed the cap | 1 |
| `upstream` | 5xx or network failure after the tries | 1 |
| `outcome_unknown` | A non-repeatable request failed in a way that may have taken effect | 1 |
| `job_expired` | A stored job handle is no longer readable | 1 |
| `bad_response` | The answer did not have the documented shape; the connector never guesses | 1 |
| `stuck` | The source cannot advance, for example a window the API cannot split | 1 |

The summary line gains `requests`, `waited_ms`, and any counter the connector reports, such as `credits_used`. This amends [P3.1 D1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md). [pass 1]

### D7 — A batch with no rows is a checkpoint

A connector may yield a batch with no rows and a new cursor, for example right after it starts a remote job. The runner treats such a batch as acknowledged at once and saves its cursor. This clarifies [P1.3 D2](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md). L1 of P1.3 still holds, because a job handle points past no row. [pass 1]

## Invariants

- **L1 —** No secret value appears in config, the state file, a log line or an error message. [pass 1]
- **L2 —** A request marked billable and not safe to repeat is never sent twice for one decision, except after a 429 or 529 answer, which says the request was not taken. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-1 | Every Firecrawl 429 carries `Retry-After` | The errors page says "when available" | D3 | One live 429 answer, or the API's rate-limit source |
| B-2 | Phase 1 runner accepts a batch with no rows | P1.1 and P1.3 drafts are silent | D7 | Confirm when P1.1 and P1.3 are reviewed; amend their text |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G4, D1–D7, L1–L2, B-1, B-2 | First pass: shared client plus connector contract for HTTP APIs | D1: a generic connector driven by request templates, which grows into a language once a job flow and a cursor flow both need special cases. D1: run-time plugins, which add loading and trust questions for two connectors. D3: parallel requests, because both APIs bill or limit per account and Orbit's batches are small. D4: storing the vendor's own paging cursor, which Notion advises against | owner, t437u and t438u (scope: Firecrawl and Notion); D1–D7 proposed by designer, not reviewed |
