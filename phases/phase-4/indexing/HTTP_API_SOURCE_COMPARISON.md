# How Firecrawl and Notion differ as Orbit sources

**Kind:** synthesis
**Source:** Synthesizes [FIRECRAWL_API_READING.md](FIRECRAWL_API_READING.md) and [NOTION_API_READING.md](NOTION_API_READING.md)
**Concerns:** Phase 4 objective, the connector contract (P4.1)
**Verdict axis:** proposal
**Status:** draft

**Question:** What do the two APIs share, and where must a connector hide a difference?

## Answer in plain language

Both are authenticated HTTP APIs with plan-based rate limits, `Retry-After` on 429, paged results and billing or sharing rules that a caller must respect. A shared client can own auth, pacing, retries and redaction for both. [I]

They differ in how work is found and resumed. Notion is a cursor API: Orbit asks for rows edited since a timestamp, and each answer holds the next page. Nothing runs on Notion's side between calls. Firecrawl crawl is a job API: Orbit starts work on Firecrawl's side, receives a job id, and polls. The job keeps running and costing credits whether or not Orbit is alive. [I]

## Why it matters for this project

The contract in P4.1 must hide this difference behind one resume value, the cursor. For Notion the cursor is a timestamp. For Firecrawl it is a job handle. The runner stores either as opaque JSON, so Phase 1 does not change. The difference still reaches three places: what a retry may repeat, what a crash costs, and what completeness means. [I]

## How it works

The table below follows one failure, a crash after the first result page was acknowledged.

| Aspect | Notion, cursor flow | Firecrawl crawl, job flow |
|--------|---------------------|---------------------------|
| What Orbit starts | One query per window; nothing remote persists | One job that runs remotely and bills per page |
| Checkpoint holds | Last acknowledged `last_edited_time` | Job id and the `next` link of the last acknowledged result page |
| After a crash | New query from the saved timestamp; boundary rows resent | Same job polled again; unread result pages still there |
| What may expire | Nothing Orbit stores; cursors are not stored | Job results, 24 hours after completion |
| Repeat risk | A repeated query costs only requests | A repeated start spends credits again |
| Completeness | The query ends with `has_more` false and no `incomplete` status | Status terminal, then no `next`; failed pages listed apart |
| Incremental | Server-side filter on `last_edited_time` | None: a rerun is a full crawl |
| Rate-limit shape | About 3 requests per second per connection, plus a workspace budget | Per-minute limit per endpoint, plus concurrent browsers |

## Key findings and evidence

- Rate limits and `Retry-After` on 429 are documented for both. (Both reading notes, Key findings.) [S]
- Firecrawl results expire 24 hours after completion; Notion cursors are advised against storing. (Reading notes.) [S]
- Firecrawl has no server-side incremental filter in the pages read; Notion documents a `last_edited_time` filter. (Reading notes.) [S]
- Both offer webhooks that need a public HTTPS receiver. (Reading notes.) [S]

## Limits and unknowns

This note is inference over two draft notes, each from docs and not from a call. The comparison of repeat risk rests on the docs' silence about crawl idempotency (P4.3 B-1).

## Research recommendation

**Recommendation:** adapt. One shared client, one cursor contract, two connectors that differ only in request planning and cursor content.
**Considered:** one generic REST connector configured by templates. The job flow's stored handle and the cursor flow's windowing would each need special cases, so the template grows into a language.
**Why / consequences:** the contract stays small. A third API with a third flow may force a change to it.
**Do not copy:** the SDKs' wait-for-completion and auto-pagination helpers. They hide the handle and the cursor that Orbit must checkpoint.

## Technical references

### See also

- [P4.1 API source contract](../PHASE4_P4.1_API_SOURCE_CONTRACT.md), which this note feeds.
- [P4.3 Firecrawl connector](../PHASE4_P4.3_FIRECRAWL_CONNECTOR.md) and [P4.4 Notion connector](../PHASE4_P4.4_NOTION_CONNECTOR.md).
