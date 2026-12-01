# Phase 4 research index

Status: **draft** (2026-12-01). Design only; nothing here is binding until Gabriel says yes.

**Objective:** know how Firecrawl and Notion expose records, paging, change detection, limits and errors, and what Cosmos needs from an API record, so P4.1 to P4.4 design against facts.

**Exit criteria:** every limit, retry class and paging rule used in P4.1 to P4.4 is cited to an official page retrieved on a stated date, and every unverified item is a numbered blocker in the spec that uses it.

**Locked defaults** (Gabriel, chat t437u, t438u): Firecrawl and Notion are the first two API connectors; results go to Cosmos through the existing Orbit sink; design only, DRAFT; no DBOS.

**Open research:** the blockers listed in P4.1, P4.2, P4.3 and P4.4. None was probed with a live call, because that needs a Firecrawl key and a Notion token.

**Entrypoints and reading order:** the comparison note first, then the two API notes, then the Cosmos note.

**Research order:** official public docs only, retrieved 2026-12-01. No local pin exists for either API.

| Note | Question | Status |
|------|----------|--------|
| [`HTTP_API_SOURCE_COMPARISON.md`](HTTP_API_SOURCE_COMPARISON.md) | What do the two APIs share, and where must a connector hide a difference? Feeds P4.1 | **draft** (2026-12-01) |
| [`FIRECRAWL_API_READING.md`](FIRECRAWL_API_READING.md) | How do scrape, crawl and map work, page, expire, cost and limit? Feeds P4.1, P4.3 | **draft** (2026-12-01), docs only |
| [`NOTION_API_READING.md`](NOTION_API_READING.md) | How does Orbit read changed rows and bodies from a data source within limits? Feeds P4.1, P4.4 | **draft** (2026-12-01), docs only |
| [`COSMOS_FOR_API_SOURCES.md`](COSMOS_FOR_API_SOURCES.md) | Which Cosmos facts decide keys, shape and size of API rows? Feeds P4.2 | **draft** (2026-12-01), not re-read at file and line |
