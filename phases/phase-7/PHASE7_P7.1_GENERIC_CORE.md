# P7.1 Generic core

**Status:** **DRAFT** (2026-12-01, pass 3)
**Kind:** Decision
**Depends on:** P1.1 (loop, config, CLI); P1.3 (checkpoint after acknowledgement, at-least-once, no DBOS); P3.1 (rejects, dry-run, logs); P5.1 to P5.3 (serve, backoff, health); P6.1 (destination interface); P6.6 (token provider)
**Feeds:** P7.2, P7.3, P7.4; listed amendments to P1.1, P1.2, P1.3, P3.1, P4.x, P5.x and P6.x
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

Phases 1 to 6 describe a working syncer, but the core loop still knows product names: a missing `target.type` means Cosmos, kind checks hard-code that rows go to Cosmos and files go to Rift, and lake-only rules such as `/describe` sit next to generic ones. Gabriel asked first whether Orbit can post to any API, not only Cosmos (chat t450u), and then why the core should be specific to Rift or Cosmos at all: make it generic, and treat Rift and Cosmos as use cases (chat t451u).

This subphase names what the core is, and what it must not know.

## Problem or Decision

What belongs in Orbit's core, and what must move into connectors? Does the core still default a job to Cosmos?

## Constraints (locked unless reopened)

- L1. Jobs stay one process, at-least-once, no DBOS (P1.3). A batch is checkpointed only after it is acknowledged (P1.3 D2).
- L2. Secrets never appear in config. They are named only by environment variables, or by a credential name already designed in P6.6.
- L3. The core offers somewhat general-purpose seams and hides connector knowledge behind them (modular-design: deep modules, no kitchen-sink core, no leak of one API's quirks into the loop).
- L4. Design is prose and tables only. No code, no snippets, no YAML, no SQL. Earlier phase text is not edited; amendments are listed.

## Decision and design

**D1. The core knows seams and run rules. It knows nothing about Cosmos or Rift, and nothing about any other product connector.**

The core is the composition of these parts, and only these parts:

| Part | What the core knows | Where it was first designed |
|------|---------------------|-----------------------------|
| Source seam | A source yields a batch of records or files and a cursor-after; Check and Describe exist on the source | P1.1, extended by P4.1 and P6.1 |
| Destination (sink) seam | A destination accepts a batch, returns what was acknowledged, and offers Check and Describe | P6.1 D1; tightened in P7.2 |
| Record and file batch model | A batch is either records (rows) or files (bytes on disk), not a mix in one Write | P6.1 D3, restated as a batch model, not a product rule |
| Checkpoint ordering | The cursor is saved only after the destination reports the batch (or a prefix) acknowledged | P1.3 D2, P6.1 D4, P6.5 D1 |
| Scheduling | `orbit serve` starts jobs on an interval or cron, one run at a time per job, with a process-wide floor | P5.1 |
| Token provider | Get, Recover, Check, and Auth for credentials that need a token | P6.6, with a listed amendment so it is not Drive-only |
| Failure classes | A failed run has a class (including `auth`) that the summary line and serve backoff can use | P4.1, P5.2, P6.6 |
| Rejects folder | Permanent record or file failures can stop or skip, with max_rejects defaulting to 0 | P3.1 |
| Catalog and configured catalog | A source lists collections; a job names which collections to run and how, including a destination-specific target per collection | P7.2 |
| `orbit discover` | Prints a source's catalog (collection names, record or file nature, supported sync modes, default cursor, default primary key) so the operator does not hand-write them | P7.2; listed amendment to P1.1 |
| `orbit run` and `orbit serve` | Run is the one-shot command; serve is the long-running command; dry-run and check never make a write and never move a cursor; discover never writes or checkpoints either | P1.1, P3.1, P5.1, P7.2 |

Product names do not appear in those parts. Cosmos, Rift, the generic HTTP sink, Postgres, S3, Drive, Notion and Firecrawl are connectors (plugins) against the seams. The job file names a connector by a type string. The core loads that connector and talks to it only through the seam. Adding a connector does not change the loop, the checkpoint rule, or serve.

**D2. Connectors hide product knowledge. The core does not special-case them.**

A connector may be specialised. The Cosmos connector may call `/describe`, refuse a table that is not replay-safe, send Prefer, and parse per-row lake status. The Rift connector may write a non-main `agent/` branch, use if-match, and commit once per batch. That knowledge lives in the connector, not in the core, and not in a sibling connector such as HTTP (P7.3, P7.4).

The job is the composition root: it names a source type and a destination type, and the core wires them. There is no plugin marketplace and no out-of-process connector protocol in this phase. Connectors are in-process implementations of the seams, selected by the type string.

**D3. A destination type is required. A missing `target.type` is a configuration error, exit 2. The core has no product default.** [pass 2]

The core never infers a destination type. Check fails with exit 2 when `target.type` is absent or empty, the same class as any other configuration error (P1.1 D5). There is no default, including no Cosmos default and no compatibility window that warns and then assumes Cosmos. The job file must name an explicit type that selects a connector. Catalog check (P7.2) runs only after that type is present. [pass 3]

## Consequences

- The loop, the checkpoint, serve, rejects and the token provider can be described without mentioning Cosmos or Rift.
- A job that omits `target.type` fails Check with exit 2. [pass 2]
- Operators learn a source's collections with `orbit discover` and configure a collections list in the job file (P7.2). [pass 3]
- A new destination (HTTP in this phase, or another later) is a new connector, not a fork of the loop.
- Listed amendments move product rules out of the earlier core-looking text, without editing that text.
- Kind routing of the form "Drive goes to Rift, rows go to Cosmos" leaves the core (P7.2).

## Alternatives considered

- Keep Cosmos as the built-in sink and add HTTP beside it, with the core still defaulting to Cosmos (the first draft of this phase, answering only t450u). Rejected after t451u: that still makes the core specific to one product.
- Make Cosmos and Rift presets of the HTTP connector. Rejected: it would leak lake and Rift knowledge into a general HTTP module, or force that knowledge into templates. They are sibling connectors, not HTTP profiles (P7.3 D1, P7.4).
- A kitchen-sink core with a flag for every product quirk. Rejected by the modular-design rule against config-parameter sprawl and against leaking one API's quirks into a general module.

## Notes and residual risks

- Earlier phases will still read as if Cosmos were the centre, until their text is revised in a later pass. This phase lists amendments only.
- The token provider was designed around Drive consent. D1 treats the seam as core and the Drive (and later client-credentials) grants as adapters; that is a listed amendment to P6.6, not an edit of it.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | D1–D3, L1–L4 | First pass: a product-agnostic core; connectors hide product knowledge; destination default left as Q8 | Making Cosmos and Rift presets of the HTTP connector. A kitchen-sink core with a flag for every product quirk. Keeping a silent Cosmos default in the core (held as Q8) | designer, not reviewed |
| 2 | 2026-12-01 | draft | D3, Q8 | Q8 resolved: a missing `target.type` is always a configuration error, exit 2; the core has no product default | A temporary `cosmos` default with a Check warning, then a later error (the pass-1 recommendation). A silent `cosmos` default (P6.1 D2) | owner, Q8=always an error (exit 2, no Cosmos default) |
| 3 | 2026-12-01 | draft | D1, D3 | Catalog and `orbit discover` added to the core; catalog check, not capability matching, runs after a required destination type | Capabilities-and-needs matching in the core. Using Airbyte's name for catalog units | owner, t455u, t456u, t457u |
