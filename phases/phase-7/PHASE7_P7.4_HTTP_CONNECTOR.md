# P7.4 Generic HTTP sink connector

**Status:** **DRAFT** (2026-12-01, pass 3)
**Kind:** Decision
**Depends on:** P7.1, P7.2, P7.3; P6.1 (Check, Write, Describe)
**Feeds:** P7.5, P7.6, P7.7
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

The generic core (P7.1) and the sink contract (P7.2) need at least one destination that is not a product-specific adapter. Gabriel asked for a way to post to any API, not only Cosmos (chat t450u). This subphase places the HTTP sink as a connector on that contract. The details of URL, auth, body, mapping, idempotency, status and checkpoint follow in P7.5 to P7.7.

## Problem or Decision

How does the HTTP connector sit beside Cosmos and Rift? What does it advertise? How do Check, dry-run, run and serve behave? Are file uploads in scope?

## Constraints (locked unless reopened)

- L1. HTTP is a sink connector, not a new seam, and not the parent of Cosmos or Rift (P7.1 D2, P7.3 D1).
- L2. Check and dry-run never send a write and never move a cursor (P7.1 D1).
- L3. Secrets never appear in config (P7.1 L2).
- L4. Design is prose and tables only.

## Decision and design

**D1. HTTP is a sibling sink connector. It accepts record collections, supports `append` and conditionally `append_dedup`, and keeps acknowledgement inside the connector.** [pass 3]

`target.type` of `http` selects this connector. It is not a preset host for Cosmos or Rift, and those connectors are not implemented as HTTP profiles (P7.3 D1).

What it declares (P7.2 D3, D7):

| Declaration | HTTP connector in this phase |
|-------------|------------------------------|
| Accepts | record collections only |
| Destination sync modes | `append` always. `append_dedup` when an idempotency header is enabled, or when an upsert-style endpoint is configured (P7.6). `overwrite` is not offered |
| Limits | Per destination, default 1000 records and 1 mebibyte, independent of the Cosmos connector's caps (P7.6), inside this connector |
| Acknowledgement | Whole-request, from the success list in P7.7, reported to the core as ack or not. No per-item body parsing in this phase. The core does not parse HTTP statuses itself (P7.2 D6) |
| Destination-specific target | The request URL, or a path on the job's destination URL when the job lists more than one collection (P7.2 D4) |

**D2. File sources to HTTP, including multipart upload, are out of scope for this connector in this phase.**

Sending a Drive file as a multipart body, or as a raw PUT of bytes, is a different connector (or a later extension that would accept file collections). Folding it into this record-oriented connector would flatten two concerns. Check fails a file collection aimed at this connector (P7.2 D5), until this connector, or a successor, declares that it accepts files.

**D3. Check and dry-run never send a write.**

Check, for an `http` target, does all of the following and then stops:

- Confirms the type is `http`, the URL and method are present and valid, and the body mode is one of the three modes in P7.6.
- Confirms every named environment variable for secrets is set. It does not print the values.
- Confirms HTTPS, except for a loopback host (P7.5).
- Confirms the configured catalog against this destination's declaration (P7.2 D5).
- If a health URL is configured, it sends one GET (or the configured health method) to that URL, with the same auth as the write, and accepts a 2xx as healthy. A missing health URL is not a failure. The health request is not a write and does not move a cursor.
- It does not POST, PUT or PATCH the destination URL, and it does not checkpoint.

Dry-run (`orbit run --dry-run`) walks the source, applies the mapping, and logs, for each would-be request: the method, the URL with secrets redacted, the names of headers (not values that came from secrets), the body mode, the record count, and the body size in bytes. It does not send the write, and it does not checkpoint.

**D4. `orbit run` and `orbit serve` use the same Write path.**

A scheduled job in `orbit serve` is an ordinary job (P5.1 D1). The HTTP connector does not add a second poll floor of its own. The process-wide 1-second floor in P5.1 still applies between job starts. Rate limits on the destination are handled inside Write as retried statuses (P7.7), not as a serve-level timer. `orbit run` for a single job is the same Write, once.

**D5. Describe reports the configured URL, method, body mode, mapping, and the declaration in D1, in operator terms. It does not call the destination unless a health URL is set, in which case it reports the health check result. It does not invent a schema handshake; that remains a Cosmos connector duty (P7.3 D2).**

## Consequences

- Operators post to an arbitrary REST API by setting `target.type` to `http`, when the configured catalog names record collections and a supported destination sync mode. [pass 3]
- Cosmos and Rift jobs are unchanged in behaviour, and are not routed through this connector.
- File-to-HTTP and vendor presets are later work.

## Alternatives considered

- Make Cosmos a built-in HTTP preset. Rejected in P7.3 D1.
- Accept files in v1. Rejected: a different module; see D2 and gate Q3.

## Notes and residual risks

- A specialised connector may still use HTTP as a transport internally. That is an implementation detail of that connector, not a preset of this one.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | D1–D5 | First pass: HTTP as a sibling record destination, with check, dry-run, and files out of scope | Making Cosmos an HTTP preset. Accepting files in v1 | designer, not reviewed |
| 3 | 2026-12-01 | draft | D1, D3, D5 | Declaration is destination sync modes and accepted collection nature, not capabilities. Per-collection URL or path is the destination-specific target | HTTP overwrite. File collections on this connector | owner, t455u, t456u, t457u |
