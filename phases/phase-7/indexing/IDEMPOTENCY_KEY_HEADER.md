# Identifying a retried request

**Kind:** module
**Source:** IETF HTTPAPI Working Group Internet-Draft draft-ietf-httpapi-idempotency-key-header-09, published 2026-11-21, expires 2027-05-25, https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-09, retrieved 2026-12-01. This is a draft, not an RFC.
**Concerns:** Phase 7 objective: at-least-once delivery to an arbitrary HTTP API without creating duplicates when a crash is replayed
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How should a client identify a retried request so a crash-replay is safe?

## Answer in plain language

The working-group draft defines an Idempotency-Key request header: a unique string the client sends so the server can recognise a later retry of the same request. The key must not be reused with a different body. The draft recommends a random UUID for clients that have no better value, and it lets a resource define what uniqueness means. A later retry of the same key and body should get a response consistent with the first completed request. The header is not yet an Internet Standard, and a server is not required to honour it. [S]

## Why it matters for this project

Orbit delivers at least once (P1.3). A Cosmos table is replay-safe by construction (P1.2 D1) and P1.2 D3 therefore sends no idempotency key. A generic API may treat a repeated POST as a new create. The destination needs a stable key for the same batch or record so a replay is recognised, and the header name must be configurable because the draft is not finished and many APIs use a different name. [I]

## How it works

Take a batch whose records have stable keys. The destination derives one header value from those keys (and the job name), sends it with the POST, and, if the process dies before the response, sends the same value and the same body again. A server that implements the draft treats that as a duplicate and does not create a second resource. A server that does not implement it may create a duplicate; that risk is on the operator and is a blocker for any given API. [S][I]

## Key findings and evidence

- The header is an Item Structured Header whose value must be a String. (draft-09, section 2.1, citing RFC 9651.) [S]
- The key must be unique and must not be reused with a different request payload. A resource may define uniqueness; unless it does, two keys are the same only if their values match exactly. A UUID or similar random identifier is recommended. (draft-09, section 2.2.) [S]
- A resource may fingerprint the payload and store it with the key. A later request with the same key and a different fingerprint should fail, typically with 422. A retry after the original completed should get a consistent completed response. A concurrent retry before completion may get a conflict, typically 409. (draft-09, sections 2.4, 2.6, 2.7.) [S]
- Without prior knowledge, a general client cannot assume the server will respect the header. (draft-09, section 2.5.1.) [S]
- The document is an active Internet-Draft, last updated 2026-11-21, and expires 2027-05-25. It is not an RFC. [S]

## Limits and unknowns

Inspected: draft-09 as retrieved 2026-12-01. Not executed. The draft may change before it becomes a standard (B-1). Whether any particular operator API honours this header, or uses another name, cannot be verified here (B-2). The draft's UUID recommendation would be wrong for Orbit if a new random value were minted on every retry: the replay would look like a new request. A key derived from the job and the record or batch keys, stable across retries and different when the payload's keys change, fits the "must not reuse with a different payload" rule better for this project. [I]

## Research recommendation

**Recommendation:** adapt. Offer a configurable header, defaulting to Idempotency-Key, whose value is derived from the job and the record or batch keys, and is reused on retry of the same body. Do not mint a fresh random value per attempt. Do not assume the server honours it.
**Considered:** always sending a new UUID, which defeats replay safety; making the header mandatory, which would break APIs that reject unknown headers.
**Why / consequences:** a crash-replay can be recognised by a server that implements the draft or an equivalent header. The cost is that a server that ignores the header can still duplicate, and that a mapping change for the same keys can produce a 422 on servers that fingerprint.
**Do not copy:** treating the draft as a finished standard, or sending the header to Cosmos (P1.2 D3: lake tables reject it).

## Technical references

### Source documentation

- draft-ietf-httpapi-idempotency-key-header-09, 2026-11-21, https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-09, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| draft-09 sections 2.2 and 2.6 | Uniqueness and how a retry should be answered |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| draft-09 section 2.7 | 400, 422 and 409 when the key is missing or reused badly |
