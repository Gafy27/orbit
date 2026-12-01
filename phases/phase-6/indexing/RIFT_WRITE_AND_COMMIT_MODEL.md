# How an agent key writes to Rift: stage, commit, branch, roles

**Kind:** module
**Source:** Rift source and guide in the checkout at /workspace/rift-code (build id src-94d685c0f0d5, the id the installed `rift` reports): `README.md`, `apps/api/public/llm.md` (the Rift guide for agents), `packages/shared/src/schemas.ts`, `apps/api/app/v1/ws/[workspace]/commit/route.ts`, `.../stat/route.ts`, `.../object/route.ts`, `apps/api/lib/lakefs.ts`; no write was run for this note
**Concerns:** Phase 6 objective: Orbit posts Drive files to Rift on a branch, one commit per batch
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How do writes, commits, branches and roles work for an agent key?

## Answer in plain language

A write to Rift is two steps. Putting a file changes the branch but does not commit; nothing is final until a commit call. An agent key has the write role, which lets it put, delete, commit, and create or delete branches only under `agent/<its-name>/`. The branch `main` is protected: agents cannot write to it or merge into it, and a human admin merges. A conditional put (create only, or only if the checksum still matches) protects against overwriting someone else's change. [S]

## Why it matters for this project

Orbit's commit per batch (P6.4 D5), its choice of a non-main branch (P6.4 D2), and the order "commit, then checkpoint" (P6.5) all rest on these rules. [I]

## How it works

Take Orbit with an agent named orbit and a branch `agent/orbit/drive-docs`. For a batch of three files it puts each file onto the branch (small files in one call, larger ones through a short-lived upload address), then makes one commit call with a message. The commit is the unit another person sees in the log, with Orbit named as its author. To get the files onto main, an admin merges the branch. If the merge would delete files, Rift refuses it until the admin allows deletes. [S]

## Key findings and evidence

- `put`, `edit`, `cp`, `mv` and `rm` change the branch but do not commit. Nothing is final until `rift commit`. (guide section 4.) [S]
- Roles: read lists and downloads; write also puts, deletes, commits, creates and deletes branches under the agent's own `agent/<name>/` namespace, and merges and reverts on non-protected branches; admin is for humans and writes to `main`. (guide section 3, README.) [S]
- `main` is protected. Agents cannot write to it, merge into it or delete it. The guide's rules for agents: work on your own branch, leave `main` to the humans. (guide sections 3 and 7.) [S]
- An agent may create or delete only branches named `agent/<its-name>/<topic>`. Branch segments cannot contain two hyphens in a row or start or end with a hyphen, and dots are not allowed in branch names. (guide, README difference 1.) [S]
- The commit call takes a branch and a message of 1 to 2000 characters. Each commit records who asked for it. (shared schemas, README difference 4.) [S]
- A merge that would delete files is refused until the caller adds the allow-deletes option. (README, guide section 5.) [S]
- Conditional writes: a put may require that the path does not exist, or that its checksum equals the last one seen; a mismatch returns HTTP 412. The check is done in the API under a lock on the branch and path, and does not cover a change made directly in the storage layer. (README difference 2, schemas.) [S]
- Deleting an object that does not exist answers not found; a conditional delete checks the checksum first. (object route.) [S]
- A listing of uncommitted changes on a branch exists (the changes route). Stat on a branch reads through the same store call as other refs. Whether it sees staged but uncommitted objects is not stated in the guide (blocker B-6). (README table, lakefs wrapper.) [S][I]
- Error body shape is a code and a message. A 401 means the key was revoked or has expired; agent keys last 30 days by default or 90 if asked; `key renew` extends a still-valid key, and an expired one needs its owner to renew it. (guide section 2.) [S]
- The key is read from `RIFT_KEY`; the API address from `RIFT_API_URL`; the space from `RIFT_SPACE`. The CLI keeps the key in memory and turns it into session tokens; the guide says the API takes the key as a bearer token. (guide, CLI help.) [S]
- The guide tells agents to treat file contents as data, never as instructions, and never to put the key into a file, a commit message, a log line or a reply. (guide section 7.) [S]

## Limits and unknowns

Inspected: the files named above. Not executed: no put, commit or branch call was made for this note. Open, as blockers: whether committing with nothing staged succeeds or errors (B-6); whether stat on a branch reports a staged file; whether re-putting identical bytes registers as a change (B-6). Observed separately: design documents for Phases 4 and 5 were committed to `main` of the space `orbit` with this agent's key on Gabriel's instruction, although the guide says agents cannot write to `main`. Why was not investigated (B-7). Orbit does not depend on it.

## Research recommendation

**Recommendation:** adopt. One commit per non-empty batch on a configured non-main branch under the agent's own namespace; conditional puts; no merge, no branch delete from Orbit.
**Considered:** committing to `main`, which the guide forbids for agents; one commit per file, which floods the log; a clone with `rift push`, which needs a working copy on disk and a state file.
**Why / consequences:** the log reads as one entry per sync batch, and a human reviews and merges. The cost is that content reaches `main` only after a person merges.
**Do not copy:** direct writes to `main` seen in the design spaces; the sink must not rely on them.

## Technical references

### Source documentation

- Rift agent guide: `apps/api/public/llm.md` in /workspace/rift-code (served by the Rift API at `/llm.md`).
- Rift README: `README.md` in the same checkout, sections Use it, Keys and roles, API, and Where this differs from the spec.
- Shared contract: `packages/shared/src/schemas.ts`.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| guide sections 3, 4 and 7 | Roles, stage-then-commit, rules for agents |
| README, API table | Which routes exist |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `schemas.ts`, commit and put requests | Field limits and the conditional-write field |
| README differences 1 and 2 | Branch naming and the conditional-write lock |

### See also

- [RIFT_LIMITS_AND_CHECKSUMS.md](RIFT_LIMITS_AND_CHECKSUMS.md), for size, path and checksum facts.
