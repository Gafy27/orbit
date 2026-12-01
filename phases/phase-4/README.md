# Phase 4 — API sources (Firecrawl and Notion)

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** one Orbit job pulls records from an external HTTP API, first Firecrawl and Notion, and upserts them into a Cosmos table, resumes after a crash without repeating paid work where the API allows it, and sends only changed data where the API can filter.

**Status:** designing (2026-12-01). Architecture pass 1, **DRAFT**, not reviewed. Design only: no program siblings, no tickets (Gabriel, chat t437u, t438u). Next: Gabriel answers Q1 to Q5, then a live probe of the blockers with a Firecrawl key and a Notion token.

## Boundaries

- The runner, the `Source` interface, the Cosmos client and the state file are [Phase 1](../phase-1/README.md). Phase 4 adds implementations of that seam and a client library behind it.
- Postgres and S3 sources and the base row mapper are [Phase 2](../phase-2/README.md).
- Logs, dry-run, rejected rows and scheduling are [Phase 3](../phase-3/README.md). P4.1 and P4.2 amend a few lines there.
- Not in this phase: webhooks, OAuth, writing back to an API, deletes, any API other than Firecrawl and Notion.

| File | Role |
|------|------|
| `PHASE4_P4.1_API_SOURCE_CONTRACT.md` | **draft** (2026-12-01) P4.1 API source contract — D1–D7, L1–L2; one `api` source type, a connector contract, one shared API client (pacing, retries, redaction), a cursor that holds resume state only, no billable call in check or dry-run. Amends P3.1 D1 and D2; clarifies P1.3 D2. B-1, B-2 open |
| `PHASE4_P4.2_RECORD_MAPPING_AND_KEYS.md` | **draft** (2026-12-01) P4.2 Record mapping and keys — D1–D8, L1; one table per record kind, key from the API's own stable id, flat records, upsert tables only, no host-generated values, oversize rows rejected. Amends P1.2 D2 and P2.3 D1; stricter than P1.2 D1. Q5, B-1 to B-4 open |
| `PHASE4_P4.3_FIRECRAWL_CONNECTOR.md` | **draft** (2026-12-01) P4.3 Firecrawl connector — D1–D9, L1–L2; scrape, crawl and map; crawl is a job flow with a saved job handle, explicit page limit, polling only. Q1, Q2, B-1 to B-6 open |
| `PHASE4_P4.4_NOTION_CONNECTOR.md` | **draft** (2026-12-01) P4.4 Notion connector — D1–D7, L1–L2; one data source per job, a `last_edited_time` watermark, self-windowing past the 10,000-result cap, pinned API version, optional markdown body. Q3, Q4, B-1 to B-7 open |
