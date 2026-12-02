# Phase 7 — Generic core and connectors

**Status: DRAFT** (opened 2026-12-01, pass 3; Q8 resolved; Q9 withdrawn)

Design only. No code, no programs, no tickets, no reviewer. Nothing in this phase is binding until Gabriel says yes.

## Why this phase exists

Phases 1 to 6 can already run a job, but the loop still knows product names: a missing target type means Cosmos, and kind checks say that rows go to Cosmos and files go to Rift. Gabriel asked whether Orbit can post to any API, not only Cosmos (chat t450u), and then why the core should be specific to Rift or Cosmos at all: make it generic, and treat Rift and Cosmos as use cases (chat t451u).

This phase does both. It names a product-agnostic core and a sink connector contract, re-homes Cosmos and Rift as adapters, and adds a generic HTTP sink as one more connector on the same contract.

## The shape of the answer

The core knows the Source seam, the Destination (sink) seam, the record and file batch model, checkpoint ordering (save only after an acknowledgement), scheduling, the token provider, failure classes, the rejects folder, and `orbit run` / `orbit serve`. It knows nothing about Cosmos or Rift.

Cosmos, Rift, the generic HTTP sink, Postgres, S3, Drive, Notion and Firecrawl are connectors (plugins) against those seams. A source exposes a catalog of collections. Each collection declares whether it holds records or files, the source sync modes it supports, and default cursor and primary-key fields. A destination declares the destination sync modes it supports (append, overwrite, append_dedup) and whether it accepts records, files, or both. The job file holds a configured catalog: a list of collections, each with a name, a source sync mode, a cursor, a destination sync mode, a primary key when required, and a destination-specific target such as a Cosmos table or a Rift path prefix. `orbit discover` prints the source catalog so the operator does not hand-write it. `orbit check` validates the combination and exits 2 on a mismatch. The core does not contain a table that says "Drive goes to Rift" or "rows go to Cosmos".

Cosmos and Rift are specialised use-case adapters, not presets of the HTTP connector, and not part of the core. Lake knowledge (`/describe`, replay-safe tables, Prefer, schema revision, per-row status) and Rift knowledge (non-main branch, if-match, commit-as-ack) live in those connectors. The HTTP connector posts mapped records to a URL the operator names, with declared auth, limits, retries, and a whole-request acknowledgement. Field mapping is a table, not a template language. File-to-HTTP and per-item status parsing are out of scope for that connector in this phase. Secrets are named only by environment variables or by a token-provider credential.

A missing `target.type` is always a configuration error, exit 2 (Q8 resolved, P7.1 D3). There is no default, including no temporary Cosmos back-compat default.

## Research first

The research notes, under `indexing/`, feed this phase:

- Catalog, sync modes, and checkpointing as Airbyte does it (official Airbyte Protocol and catalog guide, retrieved 2026-12-01). Phase 7 uses collections for catalog units. This note feeds P7.2.
- Status codes, Retry-After, and why 202 is not a completed acknowledgement (RFC 9110, RFC 6585). Feeds P7.7.
- The Idempotency-Key header as a working-group draft, not an RFC, and why Orbit derives a stable key instead of minting a UUID on every attempt. Feeds P7.6.
- The OAuth 2.0 client-credentials grant (RFC 6749 section 4.4) as the unattended path through the token provider. Feeds P7.5.

The core-versus-connector split is a modular-design decision on top of Phases 1 to 6.

## Subphases

| ID | Title | Kind | Status | Notes |
|----|-------|------|--------|-------|
| P7.1 | [Generic core](PHASE7_P7.1_GENERIC_CORE.md) | Decision | **DRAFT** (2026-12-01, pass 3) | What the core knows; product names stay in connectors. Catalog and `orbit discover` are core. Q8 resolved: missing `target.type` is exit 2 |
| P7.2 | [Catalog, collections, and sync modes](PHASE7_P7.2_CATALOG_AND_SYNC_MODES.md) | Decision | **DRAFT** (2026-12-01, pass 3) | Catalog of collections, `orbit discover`, configured catalog in the job, check against both sides, per-collection state after ack. Replaces capabilities and needs |
| P7.3 | [Cosmos and Rift as use-case adapters](PHASE7_P7.3_COSMOS_AND_RIFT_ADAPTERS.md) | Decision | **DRAFT** (2026-12-01, pass 3) | What leaves the core; they are not HTTP presets; declared as destination sync modes and collection nature |
| P7.4 | [Generic HTTP sink connector](PHASE7_P7.4_HTTP_CONNECTOR.md) | Decision | **DRAFT** (2026-12-01, pass 3) | Sibling connector; `append` and conditional `append_dedup`; Check, dry-run, run, serve; files out of scope |
| P7.5 | [Endpoint, path templating, and authentication](PHASE7_P7.5_ENDPOINT_AND_AUTH.md) | Decision | **DRAFT** (2026-12-01) | URL, method, headers, placeholders; auth kinds; token provider; secrets never in config |
| P7.6 | [Body shape, field mapping, limits, and idempotency](PHASE7_P7.6_BODY_MAPPING_AND_IDEMPOTENCY.md) | Decision | **DRAFT** (2026-12-01) | json_array, per_record, ndjson; mapping table; 1000 / 1 MiB defaults; configurable idempotency header |
| P7.7 | [Status classification, retry, rejects, and checkpoint](PHASE7_P7.7_STATUS_RETRY_AND_CHECKPOINT.md) | Decision | **DRAFT** (2026-12-01) | 200/201/204 default success; 202 opt-in; Retry-After; P3.1 rejects; no per-item parsing; checkpoint after ack |

Build order: P7.1, P7.2, P7.3, then P7.4 to P7.7 in that order. P7.2 is the last design close for the catalog model. P7.7 is the last design close for a first HTTP implementation.

## Locked defaults (from earlier phases and from chats t450u and t451u)

- The destination interface stays Check, Write, Describe (P6.1), now the sink connector contract.
- Checkpoint only after acknowledgement (P1.3). At-least-once, no DBOS.
- Secrets never in the job file.
- The core is generic; Cosmos and Rift are use cases.
- Matching is a catalog and a configured catalog, not capabilities or needs. The units are collections.
- Design is prose and tables only.

## Decisions at a glance

| ID | Decision |
|----|----------|
| P7.1 D1 | The core is the seams, the batch model, the catalog and configured catalog, checkpoint ordering, scheduling, the token provider, failure classes, rejects, discover, run and serve. It knows no product name. |
| P7.1 D2 | Connectors hide product knowledge. The job is the composition root. Connectors are in-process, selected by a type string. |
| P7.1 D3 | A missing `target.type` is always a configuration error, exit 2. No product default, including no Cosmos back-compat default. (Q8 resolved.) |
| P7.2 D1 | A source exposes a catalog of collections. `orbit discover JOB` prints it and does not write or checkpoint. |
| P7.2 D2 | Each collection declares name, records or files, supported source sync modes, default cursor, default primary key, and whether the cursor is source-defined. |
| P7.2 D3 | A destination declares supported destination sync modes (`append`, `overwrite`, `append_dedup`) and whether it accepts records, files, or both. Limits stay inside the connector. |
| P7.2 D4 | The job holds a configured catalog: per collection, name, sync mode, cursor, destination sync mode, primary key when required, and a destination-specific target (for example a Cosmos table or a Rift path prefix). |
| P7.2 D5 | `orbit check` validates that list against both sides and exits 2 on a mismatch. A missing destination type is still exit 2 (P7.1 D3). |
| P7.2 D6 | State is per collection, in the existing job state file, saved only after ack. Acknowledgement stays inside each connector. |
| P7.2 D7 | Cosmos: records, `append_dedup` to a table. Rift: files, `append_dedup` (keep) or `overwrite` (mirror) to a path prefix. HTTP: records, `append`, and `append_dedup` when idempotency or an upsert endpoint is configured. |
| P7.3 D1 | Cosmos and Rift are specialised sink connectors, not HTTP presets, and not core. |
| P7.3 D2 | `/describe`, replay-safe checks, Prefer, schema revision, per-row status, lake limits and the Idempotency-Key omission live in the Cosmos connector. |
| P7.3 D3 | Branch policy, if-match, commit-as-ack and file kinds live in the Rift connector. |
| P7.3 D4 | Postgres, S3, Drive, Notion and Firecrawl are source connectors in the same sense. The token provider is core; grants are adapters. |
| P7.4 D1 | HTTP is a sibling sink connector: record collections, `append` and conditional `append_dedup`, acknowledgement inside the connector, own caps. |
| P7.4 D2 | File sources to HTTP, including multipart, are out of scope for this connector in this phase. |
| P7.4 D3 | Check and dry-run never send a write. Check may GET an optional health URL. |
| P7.4 D4 | `orbit run` and `orbit serve` share the same Write path. No extra serve-level floor. |
| P7.4 D5 | Describe reports the endpoint and the destination declaration; no schema handshake. |
| P7.5 D1 | URL, method (POST, PUT, PATCH), static headers, path placeholders only in per-record mode. HTTPS except loopback. No Write redirects. |
| P7.5 D2 | Auth kinds: none, bearer, api_key, basic, oauth (refresh or client credentials through the token provider). |
| P7.5 D3 | Secrets resolved at runtime and never logged. |
| P7.5 D4 | Placeholders cannot change scheme, host or port. |
| P7.6 D1 | Body modes: json_array, per_record, ndjson. |
| P7.6 D2 | Mapping is a table (source or constant to a destination name), not a template language. |
| P7.6 D3 | Per-destination caps, default 1000 records and 1 MiB, independent of the Cosmos connector. |
| P7.6 D4 | Configurable idempotency header, default Idempotency-Key, value derived from job and keys, reused on retry. Upsert is delegated to the API. |
| P7.7 D1 | Default success statuses are 200, 201, 204. 202 is opt-in. |
| P7.7 D2 | 429 and 5xx retry and honour Retry-After. 401 uses Recover once for oauth. |
| P7.7 D3 | Permanent 4xx reuse P3.1 stop or skip and the rejects folder. A batch-mode failure rejects the whole request. |
| P7.7 D4 | Per-item status parsing is out of scope for the HTTP connector. |
| P7.7 D5 | The cursor moves only after an acknowledgement, including a prefix in per_record mode. |

## Blockers (unverified facts)

- **B-1.** The default idempotency header follows draft-ietf-httpapi-idempotency-key-header-09 (published 2026-11-21, expires 2027-05-25). It is a working-group draft, not an RFC, and it may change. P7.6 D4 therefore makes the header name configurable and does not treat the draft as a finished standard.
- **B-2.** Whether any particular operator API honours that header, or an equivalently named one, cannot be verified in this phase. Honouring it is the API's duty. A server that ignores the header may create duplicates on replay.

No other official document needed for this draft was missing. RFC 9110, RFC 6585, RFC 6749 section 4.4 and RFC 7617 were retrieved on 2026-12-01.

## Open questions (gates)

Recommendations are included so the questions can be closed quickly. They are not decided until Gabriel answers.

| ID | Question | Recommendation |
|----|----------|----------------|
| Q1 | Confirm that Cosmos and Rift are specialised connectors (use-case adapters), not HTTP presets, and not part of the core. | Yes: P7.1 and P7.3. Lake and Rift knowledge would leak into a general HTTP module, or into the loop, if they were presets or core branches. |
| Q2 | Confirm that per-item status parsing inside a 2xx body is out of scope for the HTTP connector. | Yes: out of scope. Use per_record mode, or a specialised connector that advertises per-item ack (Cosmos already does). |
| Q3 | Confirm that file sources to HTTP (multipart or raw upload) are out of scope for this HTTP connector. | Yes: out of scope. A later connector can advertise files without changing the core. |
| Q4 | Confirm that 202 is not a default success status, and is only an acknowledgement when the operator opts in. | Yes: default to 200, 201 and 204 only, per RFC 9110 section 15.3.3. |
| Q5 | Should the token provider grow a client-credentials adapter (Get, Recover, Check, no Auth), as listed in the amendments below? | Yes: reuse the core token provider rather than a second fetch path inside the HTTP connector. |
| Q6 | Are the default caps of 1000 records and 1 MiB, aligned with Cosmos but independent of it, acceptable for HTTP? | Yes: operators already size jobs around those numbers, and each connector advertises its own caps. |
| Q7 | In HTTP batch modes, a permanent failure rejects the whole request, not a single item. Acceptable? | Yes: a whole-request ack cannot honestly isolate one item. Operators who need isolation use per_record mode or a per-item connector. |
| Q8 | When `target.type` is absent, should Check error (no product default in the core), or still mean `cosmos` for back-compat, with a warning? | **Resolved:** a missing destination type is always a configuration error (exit 2). There is no default, including no temporary Cosmos back-compat default. Recorded in P7.1 D3 and P7.2 D5. |
| Q9 | Is "upsert or idempotent" a sufficient replay stance for every at-least-once job, or must some jobs require upsert specifically? | **Withdrawn.** Destination sync modes replace that vocabulary. `append_dedup` is the configured mode; upsert or idempotent write is how a connector implements it. |
| Q10 | May a job configure more than one collection? | Yes: one source type, one destination type, one or more collections. A source that only offers one collection has a one-item catalog. |
| Q11 | For Rift, does `append_dedup` mean keep extra files, and `overwrite` mean mirror the prefix (P6 Q8)? | Yes, without editing P6. This is how keep and mirror are chosen in the configured catalog. |
| Q13 | May `orbit discover` and Check contact the source to list collections, including when a listing might be billable? | Yes, they may make read-only listing calls. They must not start a paid crawl or a write. Each source connector should say if its listing is billable; default is that a listing is allowed. |
| Q14 | Should Check reject `incremental` plus `append`, because at-least-once can duplicate? | No: allow it, with a warning. Prefer `append_dedup` when a primary key exists. |

## Amendments to earlier phases

Earlier phase text is not edited. These are the changes that would apply if this draft is accepted.

| Earlier unit | What Phase 7 changes | Defined in |
|--------------|----------------------|------------|
| P1.1 D1, D2 | The core loop talks only to the Source and Destination seams. `source.type` and `target.type` select connectors. The core does not know Cosmos or Rift. `http` is a new destination type. | P7.1 D1; P7.4 D1 |
| P1.1 (target config) | `target.type` is required. A missing or empty type is a configuration error, exit 2. There is no default, including no Cosmos default and no temporary back-compat default. P1.1's text is not edited. | P7.1 D3; P7.2 D5 |
| P1.1 (CLI and job collections) | A new command, `orbit discover JOB`, prints the source catalog and does not write or checkpoint. The job file holds a configured catalog: a list of collections, each with a name, source sync mode, cursor, destination sync mode, primary key when required, and a destination-specific target (a Cosmos table, a Rift path prefix, or an HTTP URL or path). P1.1's text is not edited. | P7.2 D1, D4 |
| P1.1 D3, D5 | Unchanged in rule: secrets are named, never valued; exit codes 0–3 stay. The HTTP connector and every other connector obey them. | P7.5 D3; P7.1 D1 |
| P1.2 (all) | The Cosmos client is the Cosmos sink connector, not the system's built-in sink and not part of the core. Behaviour (`/describe`, replay-safe tables only, Prefer, schema revision, field-set groups, per-row status, 1000 / 1 MiB, no Idempotency-Key) is unchanged and is re-homed as connector knowledge. Kind gating of the form "rows therefore Cosmos" leaves this document. | P7.3 D1, D2 |
| P1.3 D1, D2 | The checkpoint rule is a core rule and stays: save only after an acknowledgement. State is per collection, still in the one job state file. The core does not itself parse a lake status or a Rift commit; it takes the connector's ack report. No product name belongs in the rule. | P7.1 D1; P7.2 D6 |
| P3.1 D1 to D3 | Logs, dry-run, the rejects folder, stop or skip, and max_rejects (default 0) are core. Every sink connector reuses them, including HTTP. Dry-run still makes no write and moves no cursor. | P7.1 D1; P7.4 D3; P7.7 D3 |
| P4.1 | The six-duty API source contract is the source-side connector contract for HTTP APIs, beside this phase's sink contract. Firecrawl and Notion remain connectors on it. The shared client rules (pacing, retries, redaction) stay available to connectors; they are not a product. | P7.3 D4 |
| P4.2 | The requirement that API records go to an upsert table is expressed in the configured catalog: those jobs should use `append_dedup` at a destination that supports it, not "a Cosmos table". Incremental plus `append` is legal but warned. | P7.2 D5, D7; Q14 |
| P4.3, P4.4 | Firecrawl and Notion are source connectors. No behaviour change. | P7.3 D4 |
| P5.1 | Serve, schedules, the process lock and the 1-second floor are core. Connector-specific floors (the Drive 60-second warning) are advertised by the connector, not special-cased in serve. HTTP adds no extra floor. | P7.1 D1; P7.2 D1; P7.4 D4 |
| P5.2 | Failure, backoff and shutdown are core and apply to every connector. | P7.1 D1 |
| P5.3 | Health, ready, status and deployment are core. Status may show connector-specific fields the connector supplies; the core does not know Drive or Rift names of its own. | P7.1 D1; P7.3 D4 |
| P6.1 D1, D2 | The destination interface is the core sink seam (Check, Write, Describe). Implementations are connectors: Cosmos, Rift, and now HTTP. An absent `target.type` is a configuration error, exit 2 (P7.1 D3), not a Cosmos default. | P7.1 D1, D3; P7.2 D5; P7.4 D1 |
| P6.1 D3 | The hard-coded kind table (rows to Cosmos, files to Rift) is replaced by catalog check: collection nature against what the destination accepts, plus source and destination sync modes in the configured catalog. | P7.2 D3, D5, D7 |
| P6.1 D4 to D6 | "Safe then checkpoint" stays, and is the core rule with the connector reporting ack, per collection. One module per destination becomes one connector per type. The job remains the composition root and holds the configured catalog. | P7.1 D1, D2; P7.2 D4, D6 |
| P6.2, P6.3 | The Drive source is a source connector. Behaviour unchanged. Its 60-second warning is a connector-advertised floor (see P5.1 row). | P7.3 D4; P7.2 D1 |
| P6.4, P6.5 | The Rift sink is a sink connector. Behaviour unchanged. Commit-as-ack is that connector's ack semantic. The cursor rule it obeys is the core checkpoint rule. | P7.3 D3; P7.2 D3 |
| P6.6 | The token provider is a core part, not a Drive-only module. Drive consent remains an Auth adapter. This phase adds a client-credentials adapter (Get, Recover, Check, no Auth) for confidential clients, using RFC 6749 section 4.4. Expiry skew, one token request at a time per credential, and "secrets never in config" stay. The Personal-mode decision (P6.6 D3, Q12) is about Google user OAuth and is not reopened. | P7.1 D1; P7.3 D4; P7.5 D2 |
| Plan README | This phase is added to the phase list, the subphase list, the build order and the dependency notes, as a core-and-connectors increment, not as a replacement of Cosmos or Rift. | this file |

## What this phase does not do

- It does not implement anything, and it does not edit P1, P2, P3, P4, P5 or P6 files.
- It does not add an embedded scripting or template language.
- It does not follow Write redirects, and it does not poll a 202 status-monitor URL.
- It does not send an Idempotency-Key header from the Cosmos connector.
- It does not handle file or multipart bodies on the HTTP connector.
- It does not add an out-of-process plugin protocol or a marketplace.
- It does not copy Airbyte's on-the-wire messages, and it does not use Airbyte's name for catalog units in Orbit's own design.
- `orbit discover` does not write and does not checkpoint.
