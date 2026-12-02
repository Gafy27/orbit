# Catalog, sync modes, and checkpointing, as Airbyte does it

**Kind:** module
**Source:** Airbyte official documentation only, retrieved 2026-12-01: the Airbyte Protocol page, https://docs.airbyte.com/platform/understanding-airbyte/airbyte-protocol, which states that it contains the rules of the protocol in one place; and A Beginner's Guide to the AirbyteCatalog, https://docs.airbyte.com/platform/understanding-airbyte/beginners-guide-to-catalog, which the protocol page names as a repackaging of that information. No live Airbyte run was made. Airbyte calls these streams. This note and the rest of Phase 7 call the same idea collections, because Orbit is a batch job, not a streaming system.
**Concerns:** Phase 7 objective: replace product-specific kind tables, and the earlier capabilities-and-needs matching, with a small catalog model the operator can discover and configure
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How does Airbyte let a source describe what can be synced, let a job choose how, and checkpoint only after the destination has written?

## Answer in plain language

A source has a discover step that returns a catalog: a list of named units (collections, in Orbit), each with the source sync modes it supports, optional default cursor and primary-key fields, and whether the source itself owns the cursor. The job does not hand-write that catalog. It holds a configured catalog: for each chosen collection, a source sync mode, a destination sync mode, and, when needed, a cursor and a primary key. A destination advertises which destination sync modes it supports. The platform checks that the combination is allowed. During a run, the source may emit state; the destination repeats a state message only after it has successfully written every record that came before it. The contents of the state are a black box to the platform. [S]

## Why it matters for this project

Orbit already has sources, destinations, and a checkpoint saved after acknowledgement. What it lacked was a product-agnostic way to say which units a job runs, which incremental or full refresh applies, and how the destination should write (append, replace, or deduplicate). Airbyte's catalog, configured catalog, discover, and state-after-write rules are that shape, kept small. [I]

## How it works

Take a Postgres source. Discover lists each table as a collection, with full refresh and incremental as supported modes, and may offer a default primary key. The operator runs a discover command, then in the job names the tables to run, incremental, a cursor field, and append-dedup into a named Cosmos table. Check confirms that the table exists in the catalog, that incremental is supported, and that the destination supports append-dedup. During the run, state for that collection is saved only after the destination has acknowledged the batch. [S][I]

## Key findings and evidence

- Discover detects and describes the structure of the data and which configurations can be applied. Given a Postgres source and a valid config, discover returns a list of available tables. Its output is a catalog. (Airbyte Protocol, Discover.) [S]
- An Airbyte catalog is produced by discover and is a list of those units. After a source produces it, it should be treated as read only. A configured catalog is a list of configured entries; each describes how to sync one unit. (Airbyte Protocol, Catalog overview; Beginner's Guide summary.) [S]
- Each catalog unit's supported sync modes are full refresh and incremental. By default, all sources support full refresh; even if the list is empty, full refresh can be assumed. (Airbyte Protocol, catalog unit fields.) [S]
- If incremental is supported and the source-defined-cursor flag is true, the source tracks what is new or updated internally, and a configured cursor field is ignored. When that flag is true, a default cursor field should also be set. A default cursor field, if present and not overridden, is used as the cursor. (Airbyte Protocol, catalog unit fields and cursor resolution.) [S]
- Cursor resolution for incremental is: source-defined cursor wins and cannot be overridden; else the configured cursor field; else the default cursor field; if none of those is set, the configuration is illegal. (Airbyte Protocol, Logic for resolving the Cursor Field.) [S]
- A configured entry requires the catalog unit, a sync mode, and a destination sync mode. The sync mode must be present in the discovered unit's supported sync modes. The destination sync mode must be present in the destination's supported destination sync modes. A cursor field is required if the sync mode is incremental, except where the resolution rules above already supply one. A primary key is required if the destination sync mode is a dedup mode, and is ignored otherwise. (Airbyte Protocol, configured-catalog entry fields.) [S]
- Source sync modes: incremental sends data since the last sync, using state; full refresh resends all data and ignores state. (Airbyte Protocol, Source Sync Modes.) [S]
- Destination sync modes: append adds new data to whatever already exists; append-dedup does the same and deduplicates on the primary key (the most common mode, and it requires a primary key); overwrite replaces whatever data exists in the destination for that sync. (Airbyte Protocol, Destination Sync Modes.) [S]
- The destination's actor specification includes supported destination sync modes. (Airbyte Protocol, Actor Specification.) [S]
- A destination should output a state message only if it was previously received as input. Outputting a state message indicates that all records which came before it have been successfully written to the destination. (Airbyte Protocol, Destination output.) [S]
- State lets the next extract pick up where it left off. The contents of source state are a black box to the protocol; the protocol provides an envelope and never needs to know the contents. New sources should use per-unit or global state, not legacy state. Destinations return state in the order it was received. The platform and destinations treat state as a black box. (Airbyte Protocol, State and Source; State Principles.) [S]
- The official protocol models, retrieved the same day as a companion to the protocol page, also let a source declare a source-defined primary key (used as a default if the operator does not set one), a flag that the unit is file-based, and an optional destination object name on a configured entry. Phase 7 adapts those as a default primary key, a records-or-files nature, and a per-collection destination target (for example a Cosmos table or a Rift path prefix). [S][I]

## Limits and unknowns

Inspected: the official protocol page and the beginner's guide to the catalog, retrieved 2026-12-01, plus the official protocol models for the primary-key, file-based, and destination-object-name fields the HTML page states more briefly. Not executed: no Airbyte connector was run. Airbyte's JSON schema on each catalog unit, its STDIO and socket transports, and its message envelope are not adopted. Whether a particular Orbit connector can honestly offer overwrite or append-dedup is decided in P7.2 and P7.3, not by Airbyte.

## Research recommendation

**Recommendation:** adapt. Keep Airbyte's catalog, discover, configured catalog, sync modes, destination sync modes, check-against-both-sides, and state-after-successful-write. Call the units collections. Do not adopt Airbyte's on-the-wire messages, and do not put a full schema language into the catalog in this phase.
**Considered:** inventing a new capabilities-and-needs vocabulary, which Gabriel rejected (chat t455u); keeping the hard-coded Drive-to-Rift table; copying Airbyte's protocol messages into Orbit.
**Why / consequences:** operators can discover what a source offers and configure a job without product rules in the core. The cost is a new command and a collections list in the job file, and some Airbyte features (schema, sockets, global state) are left out until needed.
**Do not copy:** treating state as something the core parses; following a write with an unacknowledged cursor; using Airbyte's name for catalog units in Orbit's own design.

## Technical references

### Source documentation

- Airbyte Protocol, https://docs.airbyte.com/platform/understanding-airbyte/airbyte-protocol, retrieved 2026-12-01.
- A Beginner's Guide to the AirbyteCatalog, https://docs.airbyte.com/platform/understanding-airbyte/beginners-guide-to-catalog, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Airbyte Protocol, Discover, Catalog, configured-catalog entries, Destination Sync Modes, State and Checkpointing | Discover, what a catalog contains, how a job configures a unit, when state may be saved |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| Beginner's Guide to the AirbyteCatalog | Worked examples of a database catalog and a configured catalog |
| Official protocol models, catalog unit and configured-catalog entry | Default primary key, file-based flag, destination object name |
