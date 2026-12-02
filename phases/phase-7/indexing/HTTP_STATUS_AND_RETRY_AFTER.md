# Status codes, Retry-After, and what "acknowledged" means

**Kind:** module
**Source:** RFC 9110 (HTTP Semantics), https://www.rfc-editor.org/rfc/rfc9110, sections 10.2.3 (Retry-After) and 15.3 (Successful 2xx), retrieved 2026-12-01 as the published text; RFC 6585 section 4 (429 Too Many Requests) for the rate-limit code, which RFC 9110 does not redefine. No live call.
**Concerns:** Phase 7 objective: a generic HTTP destination that checkpoints only after an acknowledgement
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** Which status codes mean the request is done, and how should Retry-After be honoured?

## Answer in plain language

A 2xx status means the request succeeded in HTTP's sense, but the codes are not equal as acknowledgements. 200, 201 and 204 report a completed action. 202 only says the request was accepted for later processing, and RFC 9110 is explicit that the work might never be done and that HTTP has no way to send a later status on the same request. Retry-After, when present, tells the client how long to wait before trying again; it is defined for 503 and for redirects, and 429 (from RFC 6585) is commonly sent with it as well. [S]

## Why it matters for this project

Orbit may only move a cursor after a batch is safe (P1.3 D2, P6.1 D4). Treating every 2xx as safe would checkpoint work that a 202 has not finished. Treating every 4xx as fatal would ignore 429, which should wait and retry. [I]

## How it works

Take a POST of fifty records. The server answers 200 or 201: the destination treats the request as acknowledged. It answers 429 with Retry-After of 120: the destination waits two minutes and sends the same request again, with the same idempotency key. It answers 202: by default the destination does not treat that as an acknowledgement, because the RFC says processing has not completed. [S][I]

## Key findings and evidence

- Retry-After indicates how long the user agent ought to wait before a follow-up request. With 503 it is how long the service is expected to be unavailable. With a 3xx it is the minimum wait before the redirected request. The value is an HTTP-date or a non-negative number of seconds. (RFC 9110, section 10.2.3.) [S]
- 200 (OK), 201 (Created) and 204 (No Content) are completed successes. (RFC 9110, sections 15.3.1, 15.3.2, 15.3.5.) [S]
- 202 (Accepted) means the request has been accepted for processing, but processing has not been completed. The request might or might not eventually be acted upon. There is no facility in HTTP for re-sending a status code from an asynchronous operation. The 202 response is intentionally noncommittal. (RFC 9110, section 15.3.3.) [S]
- 429 (Too Many Requests) is defined in RFC 6585 section 4 as the client having sent too many requests in a given time. That RFC says the response may include a Retry-After header indicating how long to wait. [S]
- 401 (Unauthorized) indicates missing or invalid credentials. (RFC 9110, section 15.5.2, known from the same document.) For an OAuth job, one token recovery then a single retry is already designed in P6.6; a generic HTTP destination should use that, not invent a second policy. [I]

## Limits and unknowns

Inspected: the published RFC 9110 text and RFC 6585's 429 definition, retrieved 2026-12-01. Not executed: no HTTP call was made. The RFCs do not say which 4xx codes a generic client should skip rather than stop on; that is a product policy (P7.4). Whether a particular API uses 202 for work that is already durable is not knowable in general (gate Q4).

## Research recommendation

**Recommendation:** adapt. Default successful acknowledgements to 200, 201 and 204. Honour Retry-After on 429 and 503, and on other retried statuses when the header is present. Do not treat 202 as an acknowledgement unless the operator opts in.
**Considered:** treating every 2xx as success, which would checkpoint a 202 that has not finished; ignoring Retry-After, which P4.1 already honours for API sources.
**Why / consequences:** the cursor only moves past work HTTP has actually completed, unless the operator knowingly accepts 202.
**Do not copy:** following a write request through a 3xx redirect, which can send a body to a different host than the config named.

## Technical references

### Source documentation

- RFC 9110, sections 10.2.3 and 15.3, https://www.rfc-editor.org/rfc/rfc9110, retrieved 2026-12-01.
- RFC 6585, section 4, 429 Too Many Requests.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| RFC 9110 section 15.3.3 | Why 202 is not a completed ack |
| RFC 9110 section 10.2.3 | The Retry-After syntax |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| RFC 6585 section 4 | 429 and Retry-After together |
