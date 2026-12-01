# Drive request budget, errors and the schedule floor

**Kind:** module
**Source:** official Google Drive API pages retrieved 2026-12-01: https://developers.google.com/workspace/drive/api/guides/limits (page last updated 2026-12-01), https://developers.google.com/workspace/drive/api/guides/handle-errors; no local pin, no live call
**Concerns:** Phase 6 objective: a Drive source that backs off correctly and a sensible lowest poll interval for `orbit serve`
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** What request budget and error behaviour must the Drive source respect, and what is the right schedule floor?

## Answer in plain language

Drive meters requests in quota units. A list call costs 100 units, a metadata read 5, a download or export 200, and fetching a start page token 5. The project may use 1,000,000 units a minute and one user 325,000 units a minute. A one-minute poll that asks the change log once costs 100 units a minute, far under either limit, so the quota does not set the floor; Rift commit churn and politeness do. Over-limit answers are 403 or 429 and are retried with exponential backoff. [S]

## Why it matters for this project

P6.3 D8 reuses the shared API client rules of Phase 4 (pacing, retry, redaction) and needs the numbers. P6.5 D5 needs a schedule floor to warn against, in the same way P5.1 D7 does for Notion and Firecrawl. [I]

## How it works

Take a job with 2,000 changed files in a run, of which 500 are Docs that need export. The listing costs a few 100-unit calls, the 2,000 metadata reads or downloads cost 200 units each at most, about 400,000 units in all, spread over the run. If all of it landed in one minute it would pass the per-user limit of 325,000 units, which is why Orbit paces its requests instead of firing them at once. If Drive answers with a rate error anyway, Orbit waits, doubles the wait up to a cap, adds a little random delay, and tries again. [S][I]

## Key findings and evidence

- Quota units per method: read (metadata get) 5; list, including changes list and file list, 100; edit methods 50; download and export 200; start page token 5. (limits page.) [S]
- Limits: 1,000,000 units per minute per project; 325,000 per minute per user per project; a daily egress limit of 1 TiB per project that is not yet enforced. (limits page.) [S]
- Exceeding a quota returns 403 for user rate limit, and backend checks can return 429. Use exponential backoff. (limits page, errors page.) [S]
- Retry guidance: wait a base interval doubled each time plus under one second of random jitter, with a maximum backoff typically 32 or 64 seconds, and do not retry forever. (limits page.) [S]
- Other errors: 401 invalid credentials; 403 permission, including cannot download, app not authorized to the file, and insufficient file permissions; 404 not found, which also covers a file the caller cannot read; 5xx server errors retried with backoff. (errors page.) [S]
- Usage tiers: from the page dated May 1, 2026, Standard Tier limits and Scaled Tier billing take effect across all projects on April 1, 2027. Standard Tier never produces charges. A 5,000 requests per day cap named on the page applies to the Workspace MCP servers, not to the REST API. (limits page.) [S]
- Starting February 1, 2027, the page says external AI agents or similar access tools that call Google Workspace data must use the Workspace MCP servers or the command-line tool. Internal agentic use may use the REST API. The page does not say how a scheduled batch syncer is classified (blocker B-4). (limits page.) [S]
- Quotas reset at midnight Pacific Time for the daily measures. (limits page.) [S]
- The Drive API does not limit requests per day if per-minute quotas are respected. (limits page.) [S]

## Limits and unknowns

Inspected: the pages above, retrieved 2026-12-01. Not executed. Not stated: how a batch syncer is classified under the May 2026 policy (B-4); exact error reasons for oversize exports (B-3). The per-minute quota is per project, so any other job or tool sharing the Google Cloud project shares the budget.

## Research recommendation

**Recommendation:** adopt. Pace requests below the quota with a small concurrency, retry 403 rate and 429 and 5xx with truncated exponential backoff and jitter, treat other 403s per file, and warn when a Drive schedule is shorter than one minute.
**Considered:** push notifications from the change log's watch method, which need a public HTTPS endpoint Orbit does not have; a floor derived from quota, which would be arbitrary because the quota is nowhere near binding.
**Why / consequences:** a one-minute floor costs 100 units a minute for the idle poll and keeps Rift commits to real changes. The cost is that Drive changes show up in Rift up to one interval late.
**Do not copy:** the MCP quota table; it does not govern REST calls.

## Technical references

### Source documentation

- https://developers.google.com/workspace/drive/api/guides/limits, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/handle-errors, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| limits page, quota table and per-method costs | The unit costs and per-minute limits |
| errors page, 403 and 429 sections | Which errors retry |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| limits page, usage tiers | Before 2027-04-01 to re-check the tier rules |

### See also

- [DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md](DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md), for 401 and permission errors tied to the credential.
