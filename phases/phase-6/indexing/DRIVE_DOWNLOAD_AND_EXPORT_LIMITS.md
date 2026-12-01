# Download, export, sizes and checksums

**Kind:** module
**Source:** official Google Drive API pages retrieved 2026-12-01: https://developers.google.com/workspace/drive/api/guides/manage-downloads, https://developers.google.com/workspace/drive/api/guides/ref-export-formats, https://developers.google.com/workspace/drive/api/reference/rest/v3/files, https://developers.google.com/workspace/drive/api/guides/limits, https://developers.google.com/workspace/drive/api/guides/handle-errors; no local pin, no live call
**Concerns:** Phase 6 objective: file bytes that leave Drive intact and can be compared with what Rift holds
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How do binary files and Google-native files leave Drive, and what size and checksum facts exist?

## Answer in plain language

A binary file (a PDF, an image, a zip) is downloaded with a content request on the file, can be fetched in byte ranges, and carries an MD5 checksum and a size. A Google Doc, Sheet or Slide has no bytes of its own: it must be exported to a chosen format, the export is capped at 10 MB, and it carries no checksum. Such a file does carry a version number that rises on every change. [S]

## Why it matters for this project

The same Rift write path has to serve both kinds (P6.4), and the "skip if unchanged" rule needs a different test for each: the Drive MD5 for binaries, the version number and a hash of the exported bytes for native files (P6.4 D6). [I]

## How it works

Take a 40 MB PDF. Orbit asks for the file's metadata (size, MD5, whether the caller may download it), then requests the content and streams it to a temporary file on disk. If the connection drops at 25 MB it asks again with a range that starts at 25 MB. At the end it compares the MD5 of what it holds with the metadata. Take a Google Doc. Orbit asks for an export in the configured format, receives at most 10 MB, and hashes it. [S][I]

## Key findings and evidence

- Binary content is downloaded with the file get call plus the media parameter. A partial download is requested with a byte range header; the same applies to revisions. (manage-downloads guide.) [S]
- Check `capabilities.canDownload` before a download or export. Owners and, in shared drives, organizers can restrict downloading. (manage-downloads guide.) [S]
- Abusive files can be downloaded only by the owner, and only with an explicit acknowledge flag. (manage-downloads guide.) [S]
- Exporting Google Workspace document content uses the export method with a MIME type. Exported content is limited to 10 MB. (manage-downloads guide.) [S]
- Export formats: a Document exports to Word, OpenDocument, rich text, PDF, plain text, HTML, zipped HTML, EPUB or Markdown. A Spreadsheet exports to Excel, OpenDocument, PDF, zipped HTML, or CSV and TSV, which cover the first sheet only. A Presentation exports to PowerPoint, OpenDocument, PDF or plain text. A Drawing exports to PDF, JPEG, PNG or SVG. (export formats page.) [S]
- Google Vids files cannot be exported by the export method; they need the download method with long-running operations. (manage-downloads guide, export formats page.) [S]
- `md5Checksum` applies only to files with binary content. SHA-1 and SHA-256 checksums are populated only for content stored in Drive, not for Docs Editors files or shortcuts. (files resource.) [S]
- `size` is the size in bytes of blobs and Google Workspace editor files, and is absent for shortcuts and folders. (files resource.) [S]
- `version` is a monotonically increasing number that reflects every change on the server, including ones not visible to the user. (files resource.) [S]
- The largest file a user can upload is 5 TB. (limits page.) [S]
- A binary download by the get call with media, and an export, each cost 200 quota units. (limits page.) [S]
- Trying to download a Docs Editors file with the media call fails with a not-downloadable error that points to export. (errors page.) [S]

## Limits and unknowns

Inspected: the pages above. Not executed. Unstated: the error reason returned when an export would exceed 10 MB, and whether the long-running download method has a different cap for exports (blocker B-3). Unstated: whether two exports of an unchanged document are byte-identical. If they are not, the version test alone prevents most spurious commits, and a hash match is an extra, not a guarantee.

## Research recommendation

**Recommendation:** adopt. Download binaries by streaming to disk with range resume and an MD5 check; export natives to one configured format; treat the 10 MB export cap as a per-file rejection until B-3 is answered.
**Considered:** the long-running download method for all files, which adds a polling step the docs reserve for Vids and are silent about for size; exporting to PDF for everything, which loses text and structure.
**Why / consequences:** the plain calls are enough for the common case, and the MD5 gives a cheap integrity check. The cost is that very large Docs fail visibly instead of syncing.
**Do not copy:** the in-memory download samples for large files; Orbit spools to disk.

## Technical references

### Source documentation

- https://developers.google.com/workspace/drive/api/guides/manage-downloads, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/ref-export-formats, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/reference/rest/v3/files, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/limits, retrieved 2026-12-01.
- https://developers.google.com/workspace/drive/api/guides/handle-errors, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| manage-downloads guide, export section | The 10 MB cap |
| files resource, `md5Checksum` and `version` rows | Which comparison each file kind allows |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| export formats page | Choosing the per-type default |
| manage-downloads guide, partial download | Resume after a dropped connection |

### See also

- [RIFT_LIMITS_AND_CHECKSUMS.md](RIFT_LIMITS_AND_CHECKSUMS.md), for the Rift side of the checksum comparison.
