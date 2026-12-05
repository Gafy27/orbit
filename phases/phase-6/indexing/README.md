# Phase 6 research index

Status: **draft** (2026-12-01). Design only; nothing here is binding until Gabriel says yes.

**Objective:** know how Google Drive reports changes, how it serves and exports file bytes, what its auth, OAuth consent, refresh and quotas allow, and how Rift stages, commits and limits writes, so P6.1 to P6.9 design against those facts. Pass 3 adds how Composio and Nango model connected accounts, what Google requires to serve many users with Drive access, and Notion's public-integration OAuth.

**Exit criteria:** every Drive rule used in P6.2 and P6.3 is cited to an official Google page retrieved on a stated date, every Rift rule used in P6.4 and P6.5 is cited to the Rift source or guide on this box, and every unverified item is a numbered blocker in the spec that uses it.

**Locked defaults** (Gabriel, chat t446u, t447u, t448u, t449u): Orbit takes files from Google Drive and posts them to Rift; the Drive source uses OAuth with automatic token renewal, with a service account as an optional alternative; no DBOS; checkpoint after acknowledgement stays; design only, DRAFT.

**Open research:** nothing was run. No live Drive call was made, with Gabriel's account or any other (no credentials were used). No OAuth consent was performed. No Rift write was made for research. Behaviours the pages and the source do not state are blockers B-1 to B-10 in the README of this phase.

**Entrypoints and reading order:** the Changes note, the folder-scope note, the download and export note, then the auth, OAuth-consent and quota notes, then the two Rift notes.

**Research order:** official Google Drive API pages only, retrieved 2026-12-01. Rift facts come from the Rift agent guide (`apps/api/public/llm.md`), the Rift README, and the shared contract in `packages/shared/src`, in the checkout at `/workspace/rift-code` whose build id (src-94d685c0f0d5) is the one the installed `rift` reports. That checkout is the local pin.

| Note | Question | Status |
|------|----------|--------|
| [`DRIVE_CHANGES_VS_MODIFIED_TIME.md`](DRIVE_CHANGES_VS_MODIFIED_TIME.md) | Should the incremental cursor be a Changes API page token or a modified-time watermark? Feeds P6.3 | **draft** (2026-12-01), docs only |
| [`DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md`](DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md) | How does a job see only one folder tree, or one shared drive, and what must the requests say for shared drives? Feeds P6.2, P6.3 | **draft** (2026-12-01), docs only |
| [`DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md`](DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md) | How do binary files and Google-native files leave Drive, and what size and checksum facts exist? Feeds P6.3, P6.4 | **draft** (2026-12-01), docs only |
| [`DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md`](DRIVE_AUTH_SERVICE_ACCOUNT_VS_OAUTH.md) | Which credential can a long-running, unattended job hold? Feeds P6.2. Pass 1 recommended a service account; pass 2 keeps it as an alternative and moves OAuth to the note below | **draft** (2026-12-01), docs only |
| [`OAUTH_CONSENT_AND_TOKEN_REFRESH.md`](OAUTH_CONSENT_AND_TOKEN_REFRESH.md) | Which consent flow can request the Drive scopes a folder sync needs, how tokens are kept and renewed, and what happens when a refresh token dies? Feeds P6.6, P6.2 | **draft** (2026-12-01), docs only |
| [`DRIVE_QUOTAS_AND_ERRORS.md`](DRIVE_QUOTAS_AND_ERRORS.md) | What request budget and error behaviour must the Drive source respect, and what is the right schedule floor? Feeds P6.3, P6.5 | **draft** (2026-12-01), docs only |
| [`RIFT_WRITE_AND_COMMIT_MODEL.md`](RIFT_WRITE_AND_COMMIT_MODEL.md) | How do writes, commits, branches and roles work for an agent key? Feeds P6.4, P6.5 | **draft** (2026-12-01), Rift source and guide, no write run |
| [`RIFT_LIMITS_AND_CHECKSUMS.md`](RIFT_LIMITS_AND_CHECKSUMS.md) | What size, path and checksum facts does Rift state, and what does it leave open? Feeds P6.4 | **draft** (2026-12-01), Rift source and guide, no write run |
| [`CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md`](CONNECTED_ACCOUNT_MODELS_COMPOSIO_NANGO.md) | How do Composio and Nango model integrations, connected accounts, end-user ids, connect flows and dead grants? Feeds P6.6, P6.7, P6.8 | **draft** (2026-12-01), official docs only |
| [`GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md`](GOOGLE_RESTRICTED_SCOPE_AND_SECURITY_ASSESSMENT.md) | What must a public service pass to use `drive.readonly`, what does `drive.file` with the Picker change, and when does a service account fit? Feeds P6.8, P6.9 | **draft** (2026-12-01), docs only |
| [`NOTION_PUBLIC_INTEGRATION_OAUTH.md`](NOTION_PUBLIC_INTEGRATION_OAUTH.md) | What do Notion's authorization, refresh, revoke and webhook pages give a connected-account provider? Feeds P6.6, P6.8 | **draft** (2026-12-01), docs only |
