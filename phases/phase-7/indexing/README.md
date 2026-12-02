# Phase 7 research index

Status: **draft** (2026-12-01). Design only; nothing here is binding until Gabriel says yes.

**Objective:** know how a generic HTTP destination should form requests, authenticate, retry, and mark a batch safe, without turning the module into a script host or a second Cosmos client, so P7.2 (catalog and collections) and P7.5 to P7.7 (the HTTP connector) design against those facts. The core-versus-connector split in P7.1 and P7.3 is a modular-design decision on Phases 1 to 6.

**Exit criteria:** every catalog, HTTP, retry, idempotency and OAuth client-credentials rule used in the specs is cited to official Airbyte documentation, or to an official RFC or working-group draft, retrieved on a stated date, and every unverified item is a numbered blocker in the spec that uses it.

**Locked defaults** (Gabriel, chats t450u, t451u, t455u, t456u, t457u): Orbit should be able to post to any API, not only Cosmos (chat t450u); the core should be generic, with Cosmos and Rift as use cases (chat t451u); design only, DRAFT; no DBOS; checkpoint after acknowledgement stays. Matching is an Airbyte-style catalog of collections, not capabilities or needs, and the units are collections.

**Open research:** no live call was made to a third-party API for this phase. The Idempotency-Key header is a working-group draft, not a finished RFC (blocker B-1 in the phase README). Whether a given operator API honours that header cannot be verified in general (B-2).

**Entrypoints and reading order:** the Airbyte catalog and state note, then the status and Retry-After note, the idempotency-key note, and the client-credentials note.

**Research order:** official Airbyte documentation for the catalog note, and official IETF documents for the HTTP notes, all retrieved 2026-12-01. No local pin of a product API.

| Note | Question | Status |
|------|----------|--------|
| [`AIRBYTE_PROTOCOL_CATALOG_AND_STATE.md`](AIRBYTE_PROTOCOL_CATALOG_AND_STATE.md) | How does Airbyte describe what can be synced, how a job chooses, and when state is saved? Feeds P7.2 | **draft** (2026-12-01), official docs only |
| [`HTTP_STATUS_AND_RETRY_AFTER.md`](HTTP_STATUS_AND_RETRY_AFTER.md) | Which status codes mean the request is done, and how should Retry-After be honoured? Feeds P7.7 | **draft** (2026-12-01), RFCs only |
| [`IDEMPOTENCY_KEY_HEADER.md`](IDEMPOTENCY_KEY_HEADER.md) | How should a client identify a retried request so a crash-replay is safe? Feeds P7.6 | **draft** (2026-12-01), working-group draft |
| [`OAUTH_CLIENT_CREDENTIALS.md`](OAUTH_CLIENT_CREDENTIALS.md) | How does a confidential client obtain an access token without a person? Feeds P7.5 | **draft** (2026-12-01), RFC 6749 |
