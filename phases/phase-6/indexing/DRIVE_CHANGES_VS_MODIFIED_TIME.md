# Changes API page token or modified-time watermark

**Kind:** module
**Source:** official Google Drive API pages retrieved 2026-12-01: https://developers.google.com/workspace/drive/api/guides/manage-changes, https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list, https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/getStartPageToken, https://developers.google.com/workspace/drive/api/reference/rest/v3/changes, https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list, https://developers.google.com/workspace/drive/api/guides/search-files; no local pin, no live call
**Concerns:** Phase 6 objective: a Drive job that sends only new, changed, moved and removed files
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** Should the incremental cursor be a Changes API page token or a modified-time watermark?

## Answer in plain language

The Changes API keeps a log of every change visible to the account, oldest first, and hands out a token that marks a position in it. Saving that token is a cursor that also reports removals, trashing and loss of access. A modified-time watermark asks the file listing for files modified after a time. It can be scoped to a folder, but a file that was deleted or moved away simply stops appearing, so it cannot say what went. The Changes API is the better cursor. Its cost is that the log is not scoped to a folder. [S]

## Why it matters for this project

Orbit must decide whether a Drive deletion or a move out of the folder reaches Rift (P6.4 D7), and it must keep checkpoints small and resumable (P1.3). A cursor that cannot see removals would force a full re-listing to find them. [I]

## How it works

Take a job that has just finished its first full listing. It asks for the start page token before listing, keeps it, and after the listing asks for changes from that token. Each answer carries a list of changes and either a next page token, which means more pages, or a new start page token, which means the end of the log was reached. The job saves the new start page token. An hour later it asks again from that token and receives only what happened since. [S]

## Key findings and evidence

- Entries in the changes collection are in chronological order, the oldest first. (manage-changes guide.) [S]
- Store the start page token at the beginning, use it in the first changes call, follow `nextPageToken` while it is present, and store `newStartPageToken` when it is not. (manage-changes guide.) [S]
- Both the next page token and the new start page token are documented as not expiring. (changes.list and changes.getStartPageToken references.) [S]
- Each change names the file id and a removed flag. The updated file state is present when the file was not removed. A removal is reported for deletion or loss of access. (changes resource.) [S]
- The page size defaults to 100 and has a maximum of 1000. (changes.list.) [S]
- The `includeRemoved` parameter decides whether removal entries are returned. The documentation does not state its default, so the design always sets it. (changes.list.) [S]
- The changes list has no parameter that scopes it to a folder. It can be scoped to one shared drive with `driveId`. (changes.list, shared-drive guide.) [S]
- The file listing returns trashed files unless `trashed = false` is in the query, and a modified-time comparison is available in the query. A listing cannot return a file that was permanently deleted. (files.list, search-files guide.) [S][I]
- Ordering by `createdTime` is discouraged on large collections; `modifiedTime` ordering is the supported alternative. If `orderBy` is omitted the order is arbitrary. (files.list, search-files guide.) [S]
- A file listing page token is typically valid for several hours; a rejected token means restart from the first page. (files.list.) [S]

## Limits and unknowns

Inspected: the pages above. Not executed: no call was made. The pages do not say whether a trashed or moved folder produces one change per descendant file, or only one for the folder (blocker B-2). They do not say whether a metadata-only edit changes `modifiedTime`, which affects the watermark option more than the token option.

## Research recommendation

**Recommendation:** adopt the Changes API page token as the cursor, with an initial full listing taken after the start token has been fetched.
**Considered:** a modified-time watermark, which cannot report deletions or moves out and needs one list call per folder per run; a periodic full re-listing only, which spends 100 quota units per folder every time.
**Why / consequences:** the token is small, does not expire, and carries removals. The consequence is the scope filter in P6.3 D4, because the log covers more than the chosen folder.
**Do not copy:** the sample that loops on the saved token instead of the page token, which would fetch the first page again on every pass.

## Technical references

### Source documentation

- https://developers.google.com/workspace/drive/api/guides/manage-changes, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/getStartPageToken, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/changes, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| manage-changes guide, get changes section | How the token and the next page token chain |
| changes.list, query parameters | Which parameters exist, and that none scopes to a folder |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| changes resource | Field names of a change |
| files.list, orderBy and page token notes | Only if the watermark option is ever built |

### See also

- [DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md](DRIVE_FOLDER_SCOPE_AND_SHARED_DRIVES.md), for the consequence that the log is account-wide.
