# P7.3 Cosmos and Rift as use-case adapters

**Status:** **DRAFT** (2026-12-01, pass 3)
**Kind:** Decision
**Depends on:** P7.1, P7.2; P1.2 (Cosmos client behaviour); P6.4 and P6.5 (Rift sink and checkpoint ordering)
**Feeds:** P7.4; listed amendments to P1.2 and P6.4
**Reviewer:** none. Design only. Not binding until Gabriel says yes.

## Context

Gabriel's direction is that Cosmos and Rift are use cases of a generic core, not the core itself (chat t451u). They are also not presets of the generic HTTP connector (chat t450u still wants any REST API, and the modular-design rule still forbids leaking lake or Rift quirks into that module). This subphase places both products as sink connectors, and lists what leaves the core.

## Problem or Decision

What behaviour stays in the Cosmos connector and the Rift connector? What, if anything, is shared with the HTTP connector? What moves out of the core?

## Constraints (locked unless reopened)

- L1. Connector behaviour already decided in P1.2 and P6.4 is not silently changed. This phase re-homes it, and lists amendments.
- L2. The core remains product-agnostic (P7.1 D1).
- L3. Design is prose and tables only. Earlier text is not edited.

## Decision and design

**D1. Cosmos and Rift are sink connectors (use-case adapters), not HTTP presets, and not part of the core.**

Each is an in-process implementation of the P7.2 contract. The HTTP connector is a third, sibling implementation (P7.4). A "preset" that only filled HTTP fields for the lake or for Rift would have to express `/describe`, Prefer, schema revision, per-row status, Rift if-match and commit-as-ack as templates or flags. That is a poor fit and would leak one API into a general module. The right depth is a specialised connector behind the same seam.

**D2. Cosmos-specific behaviour lives in the Cosmos connector. It leaves the core.**

The following stay in the Cosmos connector, and are not core rules, and are not HTTP features:

| Behaviour | Why it is a connector concern | What it declares to the core |
|-----------|-------------------------------|---------------------------------|
| The `/describe` handshake, including the check that the table is replay-safe | Only the lake has this document, and only this connector should refuse a non-replay-safe table | Destination sync mode `append_dedup` for a replay-safe upsert table. Check fails if the table is not replay-safe |
| Schema revision and field-set groups | Lake request shaping | Hidden; the connector may split a Write into more than one lake request and still report one ack set to the core |
| Prefer merge-duplicates, and on_conflict / upsert mapping | Lake upsert, hidden behind `append_dedup` | Destination sync mode: `append_dedup` |
| Per-row lake status | Acknowledgement stays inside this connector (P7.2 D6) | The connector reports which items are acknowledged; the core does not parse lake status |
| The 1000-record and 1 mebibyte lake limits | Lake request limits, inside this connector | The connector splits writes to fit; not a catalog field |
| Accepting records only, not files | Declared on the destination | Accepts record collections, not file collections |
| Omitting Idempotency-Key, because lake tables reject it (P1.2 D3) | A lake quirk. The HTTP connector may send such a header; the core does not decide | Hidden |
| Kind gating of the form "this job is rows, therefore Cosmos" | Replaced by the catalog and Check (P7.2 D5) | Not a core rule. A record collection may target Cosmos when the destination sync mode is supported |

The Cosmos connector's Check still calls `/describe` when a Cosmos target is named. The core's Check does not. Describe for a Cosmos target may still report the lake schema, as P1.2 designed, because that is the connector describing itself.

**D3. Rift-specific behaviour lives in the Rift connector. It leaves the core.**

| Behaviour | Why it is a connector concern | What it declares to the core |
|-----------|-------------------------------|---------------------------------|
| Space, branch, put, if-match, commit | Rift's write model | Hidden behind Write |
| Writes only a non-main `agent/` branch, never merges, never deletes a branch (P6.4) | A Rift policy of this connector, not a core rule | Hidden |
| Deterministic paths and collision rules | Path layout for files | Hidden |
| One commit per batch, cursor carried in the commit, identical-content tests, keep or mirror removals | Acknowledgement stays inside this connector (P7.2 D6). Keep maps to `append_dedup`; mirror maps to `overwrite` (P7.2 D7) | The collection is acknowledged only after the commit succeeded or was confirmed unneeded |
| Accepting files only, until P6 Q1 is resolved | Declared on the destination | Accepts file collections, not record collections, until P6 Q1 is resolved |
| File-size and file-count limits | Rift and job caps, inside this connector | The connector splits writes to fit; not a catalog field |
| The Rift key taken only from an environment variable or a file reference | Secrets rule, applied by this connector | Hidden; Check confirms the reference exists |

The core does not know the word Rift. A file source may target Rift because the kinds match, not because the core has a Drive-to-Rift rule.

**D4. Source connectors are adapters on the Source seam, in the same sense.**

Postgres, S3, Drive, Notion and Firecrawl are source connectors. Their product knowledge (keyset watermarks, S3 etags, Drive changes tokens and export, Notion data-source filters, Firecrawl crawl handles) stays in those connectors. The core sees a kind (records or files), a batch, and a cursor-after. This phase does not redesign those connectors. It lists amendments so later readers do not treat them as part of the core, and so P4.1's six-duty API contract is read as the source-side connector contract for HTTP APIs, beside this sink contract.

The token provider (P6.6) is a core part (P7.1 D1). Drive's consent command, scopes and store entries are the Drive connector (and the Auth adapter) using that part. A client-credentials grant for the HTTP sink is another adapter on the same part (P7.5).

## Consequences

- P1.2 is re-homed as the Cosmos connector spec, behaviour unchanged, no longer described as the system's only sink.
- P6.4 and P6.5 remain the Rift connector spec; the checkpoint rule they obey is the core rule, the commit is the connector's ack.
- The HTTP connector can be added without editing Cosmos or Rift behaviour.
- Kind gating and `/describe` are no longer describable as core steps. Cosmos and Rift appear in the catalog model as destinations with declared sync modes and a per-collection target (a table, or a path prefix). [pass 3]

## Alternatives considered

- A single HTTP connector with Cosmos and Rift presets. Rejected, as in D1: the knowledge does not fit a mapping table, and the module would not stay general.
- Leaving `/describe` in the core Check, called only when the type is cosmos. Rejected: that is a product branch in the core.
- Moving Rift branch policy into the core as a "never write main" rule for every destination. Rejected: that policy is a Rift use case. Other destinations have their own safety rules (HTTPS except loopback, for HTTP).

## Notes and residual risks

- Until earlier documents are revised, a reader of P1.2 will still see Cosmos as the centre. The amendment table is the official pointer.
- If a future lake dropped `/describe` and per-row status, the Cosmos connector might shrink, or might become a thin HTTP profile. That is not the case today, and it would still not put lake knowledge into the core.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | D1–D4 | First pass: Cosmos and Rift as specialised connectors, not HTTP presets, with product knowledge declared as capabilities | A single HTTP connector with Cosmos and Rift presets. Leaving `/describe` in the core Check | designer, not reviewed |
| 3 | 2026-12-01 | draft | D2, D3 | Product knowledge is declared as destination sync modes, accepted collection nature, and per-collection targets, not as capabilities. Ack stays inside each connector | Keeping a capabilities column on the adapter tables | owner, t455u, t457u |
