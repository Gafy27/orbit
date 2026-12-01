# Phase 5 research index

Status: **draft** (2026-12-01). Design only; nothing here is binding until Gabriel says yes.

**Objective:** know how a Node process stops on SIGTERM, and how Docker restarts a container after a crash or a machine reboot, so P5.1 to P5.3 design against those facts.

**Exit criteria:** every shutdown, restart-policy and volume rule used in P5.2 and P5.3 is cited to an official page retrieved on a stated date, and every unverified item is a numbered blocker in the spec that uses it.

**Locked defaults** (Gabriel, chat t442u, t443u): a persistent Node process that runs continuously; it should come back after the PC reboots; no DBOS; checkpoints and upsert stay as they are; design only, DRAFT.

**Open research:** the Windows SIGTERM gap (P5.2 B-1); distribution-specific steps to enable Docker at boot (an operator fact, noted in P5.3).

**Entrypoints and reading order:** the Node signal note, then the Docker deployment note.

**Research order:** official public docs only, retrieved 2026-12-01. No local pin.

| Note | Question | Status |
|------|----------|--------|
| [`NODE_PROCESS_SIGNALS.md`](NODE_PROCESS_SIGNALS.md) | How does a Node process learn it should stop, and what happens if it does not exit on its own? Feeds P5.2 | **draft** (2026-12-01), docs only |
| [`DOCKER_DEPLOYMENT.md`](DOCKER_DEPLOYMENT.md) | What does Docker restart, when does a reboot bring the process back, and what must be on disk? Feeds P5.3 | **draft** (2026-12-01), docs only |
