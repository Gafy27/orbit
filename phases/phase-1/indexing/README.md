# Phase 1 research index

Status: **DRAFT** (2026-11-27). Design only; nothing here is binding until Gabriel says yes.

**Objective:** know exactly what `cosmos-table-api` accepts and returns, so the client obeys it without guessing.

**Exit criteria:** every header, limit, status and error class used in P1.2 is cited to `juanbrain/cosmos_engine` `stage1-deploy` at file:line.

**Locked defaults** (Gabriel, chat t412u–t423u): plain TypeScript, no DBOS; sources are a Postgres table or an S3 bucket; sink is the Cosmos REST API; design only, DRAFT; keep it simple.

| Note | Question | Status |
|------|----------|--------|
| [`COSMOS_TABLE_API_READING.md`](COSMOS_TABLE_API_READING.md) | What does `cosmos-table-api` on `stage1-deploy` expose for writes, discovery, limits and errors? | **draft**, not yet re-read at file:line. Feeds P1.2, P2.3 |
