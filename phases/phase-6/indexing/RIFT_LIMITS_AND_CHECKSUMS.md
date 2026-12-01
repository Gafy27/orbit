# Rift size, path and checksum facts

**Kind:** module
**Source:** Rift source and guide in the checkout at /workspace/rift-code (build id src-94d685c0f0d5): `packages/shared/src/transfer.ts`, `packages/shared/src/schemas.ts`, `apps/api/public/llm.md`, `README.md`, `specs/003-api-ingress.md`; no write was run for this note
**Concerns:** Phase 6 objective: which Drive files can go to Rift, by what route, and how identical content is recognised
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** What size, path and checksum facts does Rift state, and what does it leave open?

## Answer in plain language

Rift states how a file travels, not how large it may be. A file up to 1 MiB goes in one call with the bytes inside the request. A larger file is uploaded in three steps: ask for an upload address, send the bytes to storage, link the upload to the path. The upload address lives five minutes and covers one object. The checksum Rift records is the MD5 of the bytes for a single-part upload, which is the same kind of checksum Drive reports for binary files. No maximum file size, no maximum path length and no case rule is stated. [S]

## Why it matters for this project

Equal checksums mean Orbit can decide that a Drive binary and a Rift file are the same without downloading either (P6.4 D6). Unstated ceilings mean the config must carry a safe cap and the unknowns must stay blockers (P6.4 D9). [I]

## How it works

Take a 300 KB image whose Drive MD5 is known. Orbit asks Rift for the file's checksum at the branch path. The two match, so Orbit does nothing. Take a 60 MB archive that changed. Orbit asks for an upload address, streams the bytes from its temporary file within five minutes, then links the upload with the checksum and size. If the five minutes run out, the address is useless and Orbit asks for a new one and sends again. [S][I]

## Key findings and evidence

- An inline put takes bytes up to 1 MiB (1,048,576 bytes), base64 in the request body, and the server computes the checksum; the request body limit is 1.5 MiB and above it is HTTP 413. (transfer limits.) [S]
- Bigger files take the upload address, a PUT to storage, then the link call, which carries the upload id, the checksum and the size. (guide section 8, schemas.) [S]
- A presigned upload address lasts 5 minutes and covers one object. The server remembers each upload; a link must name an upload made for the same path, branch and principal, and an upload can be linked once. (README, difference 3.) [S]
- A batch request names at most 1,000 paths; the CLI sends 128 at a time and keeps 16 transfers in flight. The batch is not a transaction; each item has its own status. (transfer limits, README API table.) [S]
- The checksum is the MD5 hex digest for single-part storage uploads. (schemas, comment on the checksum field.) [S]
- A path is relative to the branch root, with no leading slash, no empty segment, and no `.` or `..` segment. The pages state no maximum length and no character or case rule. (schemas.) [S]
- The ingress spec notes that a proxy in front of the API may cap proxied request bodies at 100 MB and that large presigned transfers should bypass it. (specs/003-api-ingress.md.) [S]
- A downloaded object up to 64 KiB can come back inline; larger ones come by a presigned address. (transfer limits.) [S]
- Server-side copy and move exist as uncommitted operations on one branch. (README, CLI help.) [S]
- Each commit and merge carries the requesting principal as author metadata. (README, difference 4.) [S]

## Limits and unknowns

Inspected: the files above. Not executed. Not stated, so blockers (B-5): the maximum object size; the maximum path length; whether paths are case sensitive and which characters are refused beyond the stated segment rules; the checksum form for objects that storage receives in several parts (a multi-part checksum would not equal an MD5); whether the ceiling for a single-part upload applies. Not stated, so blocker B-6: what an identical re-put does.

## Research recommendation

**Recommendation:** adopt the inline route up to 1 MiB and the three-step route above it; compare MD5 for binaries; carry a configurable per-file size cap as a design default (not a Rift fact) until B-5 is answered.
**Considered:** always using the three-step route, which costs two extra calls for small files; a clone and `rift push`, which handles chunking for the person but not for a service.
**Why / consequences:** small files, the common case, cost one call. The cost is two code paths in the sink.
**Do not copy:** any assumption that a Rift checksum of a large object equals its MD5.

## Technical references

### Source documentation

- `packages/shared/src/transfer.ts`, `packages/shared/src/schemas.ts`, `apps/api/public/llm.md`, `README.md`, `specs/003-api-ingress.md`, all in /workspace/rift-code at build src-94d685c0f0d5.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `transfer.ts` | The numeric limits |
| README, differences 2 and 3 | Conditional writes and single-use uploads |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `schemas.ts`, object path and checksum | Path rules and the checksum comment |

### See also

- [DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md](DRIVE_DOWNLOAD_AND_EXPORT_LIMITS.md), for the Drive checksum fields.
