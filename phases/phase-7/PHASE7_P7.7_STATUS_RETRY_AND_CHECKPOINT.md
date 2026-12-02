# P7.7 Status classification, retry, rejects, and checkpoint

**Status:** **DRAFT** (2026-12-01)
**Kind:** Decision
**Depends on:** P7.4, P7.5, P7.6; P1.3 D2 (checkpoint after ack); P3.1 (rejects folder, stop or skip, max_rejects); RFC 9110 sections 10.2.3 and 15.3; RFC 6585 section 4 (429)
**Feeds:** listed amendments to P1.1 and P6.1
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

Write is only safe after an acknowledgement (P7.1 L1). A generic API does not offer the Cosmos connector's per-row lake status. This subphase decides which whole-request statuses count as success, which are retried, which are permanent, how rejects reuse P3.1, what happens with partial success, and when the cursor moves.

## Problem or Decision

Which statuses are an acknowledgement? How are Retry-After and rate limits honoured? What is the stop or skip policy for permanent 4xx? Is per-item status parsing in scope? When is the checkpoint saved?

## Constraints (locked unless reopened)

- L1. The cursor moves only after the written request is safe (P1.3 D2, P6.1 D4).
- L2. P3.1 already defines a rejects folder, a stop-or-skip choice, and max_rejects (default 0, so the first rejected record fails the job). This destination reuses that policy; it does not invent a second one.
- L3. Design is prose and tables only.

## Decision and design

**D1. Success is a whole-request status, from a default list the operator may extend.**

A write request is acknowledged only when the HTTP status is in the destination's success list.

The default success list is 200, 201 and 204 (RFC 9110 sections 15.3.1, 15.3.2 and 15.3.5). These report a completed action.

202 is not in the default list. RFC 9110 section 15.3.3 says 202 means the request has been accepted for processing, but processing has not been completed, and that the work might never be acted on. Treating 202 as safe would move the cursor past work the API has not finished. An operator who knows that a particular API uses 202 only after the write is already durable may add 202 to the success list. That is an explicit opt-in (gate Q4).

Other 2xx codes are also opt-in, not default.

The success list applies to the write request, not to a later status-monitor URL. Polling an asynchronous job is out of scope for this phase.

**D2. Retry is for transient statuses, and honours Retry-After.**

The destination retries the same request (same body, same idempotency key) when the status is 429 (RFC 6585 section 4), 503 (and other 5xx except where D3 names a permanent failure), or a network error including a timeout. 408 is retried. 409 is retried only when it is the conflict the idempotency draft describes for a concurrent retry of the same key (draft-09 section 2.6); a 409 that means a business-rule conflict is not knowable in general and is treated as permanent unless the operator lists 409 as retryable for that destination. The default is that 409 is permanent, so a generic API's "this already exists" does not spin.

Retry-After is honoured when present on a retried response, as an HTTP-date or a delay in seconds (RFC 9110 section 10.2.3). If the header is missing on 429 or 503, the destination uses the same exponential backoff already designed for API sources (P4.1), capped by a per-destination retry budget (a maximum number of attempts and a maximum elapsed wait, both configurable, with conservative defaults). Exhausting the budget is a job failure; the cursor does not move for an unacknowledged request.

401 on an oauth kind triggers one P6.6 Recover and one retry of the write (P7.5 D2). A second 401 is a permanent credential failure. 401 on bearer, api_key or basic is permanent; there is nothing to recover.

Redirects (3xx) on Write are not followed (P7.5 D1) and are not retried as success; they are a configuration or server error, permanent for that request, so a body is never resent to an unexpected host.

**D3. Permanent 4xx use P3.1's stop or skip policy, and the rejects folder.**

Statuses that are not success and not retried are permanent for that request. Typical cases are 400, 401 (after recovery has been tried, or when there is no recovery), 403, 404, 413, 415, 422, and unlisted 4xx. The operator may add a status to the retry list or to the success list; they may not silently ignore a 4xx.

The existing P3.1 policy applies:

- stop (the default when max_rejects is 0): the job fails, the request is not acknowledged, the cursor does not move, and the payload that failed is written under the rejects folder as P3.1 already specifies, with the status and a redacted description of the request.
- skip: the failed record or batch is written to the rejects folder, counted against max_rejects, and if the cap is not exceeded the job continues. In json_array or ndjson mode a permanent failure applies to the whole request, so every record in that request is rejected together; there is no honest way to skip only the bad item when the API answered for the batch as a whole. In per_record mode, only the failed record is rejected, and later records in the same Write may still be sent.

max_rejects defaults to 0, as in P3.1. A checkpoint after a skip covers only acknowledged requests, never a rejected one.

**D4. Partial success, meaning a 2xx body that lists per-item errors, is out of scope.**

Some APIs answer 200 with a body in which some items succeeded and some failed. Parsing that body requires a per-API schema: a path to the item list, a path to each status, and a rule for which item statuses are success. That is exactly the knowledge that lives in the Cosmos connector (P1.2 D4, P7.3 D2), not in the HTTP connector or the core. Putting a "response mapping" language into the HTTP connector would be a second template language, and getting it wrong would checkpoint records that failed.

The HTTP connector therefore classifies only the whole-request status (P7.2 D3, P7.4 D1). If the status is in the success list, every record in the request is treated as acknowledged. If it is not, none is. Operators whose API is not all-or-nothing should use per_record mode, so each record has its own status, or should use a specialised connector (for example Cosmos, which already advertises per-item ack).

A later optional per-item parser is not designed here. Reopening this decision would be a new subphase, not a flag on this one.

**D5. The checkpoint is saved only after an acknowledgement.**

After a successful Write request, the connector returns success for the records in that request, and only then may the core save a cursor (P1.3 D2, P7.2 D3). In per_record mode, a Write call may send several requests; the cursor may advance past a prefix of records that have been acknowledged, and must not advance past a record that has not. Implementation can write a checkpoint after each acknowledged record, or after a consecutive acknowledged prefix at the end of the Write; it must not write a checkpoint that implies a later unacknowledged record is done.

A dry-run does not checkpoint (P7.4 D3). A retried request does not checkpoint until an acknowledgement arrives. A rejected-and-skipped record is not treated as acknowledged; the cursor may move past it only as P3.1 already allows for skipped source rows, and the rejects folder is the record of what was dropped.

## Consequences

- Default behaviour matches HTTP's completed 2xx codes and Orbit's existing reject policy.
- 202 cannot silently move a cursor.
- Batch APIs that return mixed item statuses are a documented poor fit; per_record mode is the generic escape hatch.
- Serve and run share this policy (P7.4 D4).

## Alternatives considered

- Treating every 2xx as success. Rejected: 202 is not a completed ack (RFC 9110 section 15.3.3).
- A response-mapping language for per-item status. Rejected for this phase: it is a template language and it leaks per-API knowledge into the generic module.
- A new reject policy just for HTTP. Rejected: P3.1 already covers stop, skip, max_rejects and the rejects folder.

## Notes and residual risks

- Operators can opt in to 202; they are responsible for knowing that the API has already made the write durable.
- A 200 with per-item failures, if it occurs, will be checkpointed as success. That is the reason D4 pushes those APIs to per_record mode or to a specialised sink, and it is called out in gate Q2.
