# Phase 2 research index

Status: **DRAFT** (2026-11-27, pass 2). Design only; nothing here is binding until Gabriel says yes.

**Objective:** confirm the few library behaviours P2.1–P2.3 rely on.

**Locked defaults** (Gabriel, chat t412u–t418u): Postgres via `pg`; S3 via `@aws-sdk/client-s3`; credentials from env / AWS chain; no DBOS.

**Open research:** `pg` sslmode handling (below); whether the source tables have a trustworthy `updated_at` (P2.1 Q1).

| Note | Question | Status |
|------|----------|--------|
| [`SOURCE_LIBRARIES.md`](SOURCE_LIBRARIES.md) | Which library behaviours do the sources depend on? | **draft** (2026-11-27), from documented behaviour; no probe run yet |
