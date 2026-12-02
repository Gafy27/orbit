# P7.6 Body shape, field mapping, limits, and idempotency

**Status:** **DRAFT** (2026-12-01)
**Kind:** Decision
**Depends on:** P7.4, P7.5; P1.2 D3 (batch size and byte cap for the Cosmos connector, and why that connector sends no idempotency key); draft-ietf-httpapi-idempotency-key-header-09 (retrieved 2026-12-01)
**Feeds:** P7.7
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

The HTTP sink connector must turn a batch of rows into one or more HTTP bodies, map fields without an embedded scripting language, cap request size, and give a crash-replay a stable identity so a well-behaved API can avoid duplicates.

## Problem or Decision

Is the body a JSON array, one request per record, or NDJSON? Is field mapping a table or a template language? What are the default size limits? How is an idempotency key derived, and what header carries it?

## Constraints (locked unless reopened)

- L1. No embedded scripting language, and no general template language, in the destination config.
- L2. Delivery is at-least-once (P1.3). A replay of the same records must send the same idempotency key and the same body.
- L3. Secrets stay out of the job file (P7.5).
- L4. Design is prose and tables only.

## Decision and design

**D1. Three body modes. The operator chooses one per destination.**

| Mode | What is sent | When to use it |
|------|----------------|----------------|
| json_array | One request whose body is a JSON array of mapped objects, one object per record in the batch | The API accepts a batch in one call |
| per_record | One request per record, body is one mapped JSON object | The API has no batch verb, or it is not all-or-nothing (see P7.7 on partial success) |
| ndjson | One request whose body is mapped objects written as JSON text, one object per line, with a newline between them | The API documents an NDJSON or JSON-lines upload |

The Content-Type is `application/json` for json_array and per_record, and `application/x-ndjson` for ndjson, unless the operator sets Content-Type explicitly in the static headers. Character encoding is UTF-8.

There is no raw-bytes or multipart mode in this phase (P7.4 D2).

**D2. Field mapping is a table, not a template language.**

Each destination has a list of mapping rows. Each row names:

- A source field (the column or API field as the source already yielded it).
- A destination name (the JSON name in the body, or the placeholder name used in a path or header).
- An optional constant, used when the body should include a fixed value that does not come from the record (for example a type name the API requires). A row has a source field or a constant, not both.
- An optional omit-if-empty flag. When set, a missing or empty source value drops that destination name from the object, rather than sending a null or an empty string.

The mapped object is a flat JSON object: each destination name is a single key, and the value is the source value or the constant, passed through as a string, number or boolean only when the source already had that shape. This phase does not build nested objects, arrays of children, or renamed paths with dots. Nesting is a later extension if an operator needs it; it is not smuggled in as a mini-language.

Path and header placeholders in P7.5 resolve against the destination name after this mapping, so a rename is visible to the URL.

**Why a table, not a template.** A template language (even a small one with loops and conditionals) is an embedded language in the job file. It is hard to Check, hard to dry-run honestly, and easy to hide a secret or a surprising computation in. A mapping table is declarative, finite, and reviewable: every output name is a row. The cost is that APIs which need a deeply nested or computed body are a poor fit until a later phase, or until a specialised sink connector is written for that API — which is the same reason Cosmos is a specialised connector, not an HTTP preset (P7.3 D1). A constant column covers the usual "this API wants a literal type field" case without opening a language.

**D3. Batch size and byte limits are per destination, with defaults aligned to Cosmos.**

Each HTTP destination may set a maximum record count and a maximum body size in bytes. The defaults are 1000 records and 1 mebibyte, the same numbers as P1.2 D3, so an operator who already sizes jobs for Cosmos is not surprised. A batch that would exceed either cap is split into more than one request, in record order, each within the caps. A single record whose mapped body alone exceeds the byte cap is not sent; it is a permanent failure for that record and follows the skip or stop policy in P7.7.

These caps are independent of the Cosmos connector's caps. Changing one does not change the other. The core honours the cap the HTTP connector advertises (P7.2 D4).

In per_record mode, the record cap still bounds how many source rows are taken per Write call, but each record is its own request. A failed record does not automatically unsend a previous record in the same Write; acknowledgement is per request (P7.7).

**D4. Idempotency is a configurable header whose value is derived from the job and the record or batch keys. Upsert semantics are delegated to the API.**

The destination may send one idempotency header on each write request.

- The header name is configurable. The default name is Idempotency-Key, matching the IETF HTTPAPI working-group draft (draft-ietf-httpapi-idempotency-key-header-09, published 2026-11-21, expires 2027-05-25, retrieved 2026-12-01). The draft is not an RFC (blocker B-1 in the phase README). Operators whose API uses another name (for example a vendor-specific idempotency header) set that name instead.
- The header may be disabled, for APIs that reject unknown headers. When it is disabled, a crash-replay can create duplicates unless the API is otherwise replay-safe. That risk is on the operator.
- The value is derived from the job name and from the record key (in per_record mode) or from the ordered list of record keys in the request (in json_array and ndjson modes). The same records, in the same order, always produce the same value. A retry after a transient failure, and a crash-replay after a lost response, send that same value and the same body. The destination does not mint a fresh random UUID on each attempt. The draft recommends a UUID when the client has no better unique value; Orbit has a better value, the keys it already uses for checkpointing, and a new random value per attempt would defeat replay safety (see the research note).
- The draft requires that a key must not be reused with a different payload. Orbit therefore must not change the mapped body for a given key set without also changing the key, and it must not reuse a prior key for a different set of records. A server that fingerprints the body may answer 422 if the mapping changed and the keys did not; that is classified in P7.7.
- Whether a given API honours the header cannot be verified in general (blocker B-2). Honouring it is the API's duty.
- Upsert, merge, or "create if missing" behaviour is not implemented in Orbit. If the API documents that a repeated request with the same key updates the same resource, the operator relies on that. Orbit does not send a Prefer header and does not invent a merge algorithm. Prefer remains a Cosmos-only concern (P1.2 D2).

The Cosmos connector continues to omit this header (P1.2 D3, P7.3 D2). That rule is not changed.

## Consequences

- Most JSON batch APIs and most single-record POST or PUT APIs can be expressed with a mapping table and a body mode.
- APIs that need nested or computed bodies wait, or get a specialised sink.
- Replays are identifiable to a server that honours the header. Servers that do not may duplicate; that is disclosed, not hidden.
- Limits default to the numbers operators already know from Cosmos, and can be raised or lowered per destination.

## Alternatives considered

- A JSON template with placeholders and loops. Rejected: it is an embedded language, and Check cannot fully validate it without executing it.
- A JMESPath or similar expression language for each field. Rejected for the same reason; a later specialised tool could exist outside this destination.
- Always sending a random UUID. Rejected: a retry would look like a new request.
- Making the header mandatory and the name fixed. Rejected: the draft is not a standard, and some APIs reject unknown headers or use another name.
- Implementing upsert in the HTTP connector when the API has no such verb. Rejected: the connector cannot know the resource's identity rules; a specialised connector is the place for that, as with Cosmos.

## Notes and residual risks

- NDJSON has more than one informal name (JSON Lines, newline-delimited JSON). The operator is responsible for choosing the Content-Type the API documents.
- A mapping change for the same keys can produce a 422 on servers that fingerprint. That is a migration concern for the operator, not a reason to mint a new key automatically (a new key could create a duplicate).
- Blockers B-1 and B-2 apply to every use of the default header name.
