# Folder scope, recursion and shared drives

**Kind:** module
**Source:** official Google Drive API pages retrieved 2026-12-01: https://developers.google.com/workspace/drive/api/guides/search-files, https://developers.google.com/workspace/drive/api/guides/enable-shareddrives, https://developers.google.com/workspace/drive/api/guides/shortcuts, https://developers.google.com/workspace/drive/api/reference/rest/v3/files; no local pin, no live call
**Concerns:** Phase 6 objective: a job that follows one folder tree or one shared drive
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How does a job see only one folder tree, or one shared drive, and what must requests say for shared drives?

## Answer in plain language

A folder query returns only direct children, and Drive has no recursive query, so Orbit must walk the tree itself, folder by folder. A shared drive can be named directly, in the file listing and in the change log, which makes a whole-drive job simple. A folder inside My Drive or inside a shared drive has no such scope on the change log, so Orbit decides for each change whether the file lies under the chosen folder by following parent ids. Every request that may touch a shared drive must say so. [S]

## Why it matters for this project

The selection rules in P6.2 D2 and the scope filter in P6.3 D4 follow from this. A job pointed at a folder cannot trust the change log to be narrow. [I]

## How it works

Take a folder holding two subfolders. Orbit lists the folder's children, notes the two subfolders, then lists each of them, and so on until no folder is left. It records, for every folder, the id of its parent. Later a change arrives for a file whose parent is one of those subfolders; following the recorded parents reaches the chosen folder, so the file is in scope. A change for a file whose parents never reach it is ignored. [I]

## Key findings and evidence

- The `parents` query term returns only direct children. The API has no query operator or parameter to search descendant subfolders in one call; the client must traverse the tree. (search-files guide, recursive search section.) [S]
- The documented query to list a folder's live children combines the parent test with `trashed = false`. (search-files guide.) [S]
- `supportsAllDrives=true` must be sent on file get, file list, changes list and the start page token call whenever the app handles shared drives. Without it, shared drive items are not returned. (enable-shareddrives guide.) [S]
- To list a shared drive, send its `driveId`, `corpora` set to drive, and `includeItemsFromAllDrives=true`. (enable-shareddrives guide.) [S]
- To track a shared drive's changes, the start page token call and the changes call both take the shared drive's `driveId`; change ids then refer to that drive. (enable-shareddrives guide.) [S]
- The file list `pageSize` maximum is 1000. For shared drives the default is 100. (files.list.) [S]
- A shortcut is a file whose MIME type is the shortcut type, with a target id and target MIME type in its shortcut details. A shortcut has one parent; a broken target leaves a broken shortcut. (shortcuts guide.) [S]
- The `parents` field is an array on the file resource. The pages read do not say whether more than one parent can occur for a normal file (blocker B-8). (files resource.) [S]
- `driveId` on a file is set only for items in shared drives. (files resource.) [S]

## Limits and unknowns

Inspected: the pages above. Not executed. The behaviour of the change log when a whole folder is trashed or moved is not described (blocker B-2). Whether a search across `allDrives` can be incomplete is documented through `incompleteSearch`; Orbit avoids `allDrives` and uses `user` or `drive`, as the guide advises.

## Research recommendation

**Recommendation:** adapt. Take either one folder id or one shared drive id per job; walk folders client-side; send the shared-drive flags on every request; filter the change log by recorded parents; skip shortcuts.
**Considered:** an account-wide job with name filters, which has no stable scope; following shortcuts, which can leave the chosen tree and loop.
**Why / consequences:** the scope is explicit and testable. The cost is a folder map that must be kept up to date from the change log.
**Do not copy:** the samples that omit the shared-drive flags; they silently return nothing for shared drives.

## Technical references

### Source documentation

- https://developers.google.com/workspace/drive/api/guides/search-files, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/enable-shareddrives, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/shortcuts, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/files, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| search-files guide, recursive search section | That no recursive query exists |
| enable-shareddrives guide, first list of methods | Which calls need the shared-drive flag |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| shortcuts guide | If following shortcuts is ever added |

### See also

- [DRIVE_CHANGES_VS_MODIFIED_TIME.md](DRIVE_CHANGES_VS_MODIFIED_TIME.md), for why the change log is not scoped to a folder.
