# P5.3 Health, status, logs, config reload, and deployment

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Design only: no program sibling, no tickets. Gate Q7 open.
Depends on: [P5.1](PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md), [P5.2](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md), [P3.1](../phase-3/PHASE3_P3.1_RUN_OPERATIONS.md), [P1.3](../phase-1/PHASE1_P1.3_CHECKPOINTS_AND_FAILURES.md).
Research: [Docker deployment](indexing/DOCKER_DEPLOYMENT.md), [Node process signals](indexing/NODE_PROCESS_SIGNALS.md).

## Design explained

The serve process is only useful if an operator can see that it is up, see what each job last did, and have it come back after the machine reboots. This unit adds a small HTTP surface, keeps the existing JSON-line logs, and describes how to run the process as a container or as a host service. [pass 1]

Take a container started with the restart policy `unless-stopped`, a volume on the state directory, and Docker itself enabled at boot. The machine is powered off and on. Docker starts, starts the container, and `orbit serve` loads each job's checkpoint and continues. A mid-batch write from the power cut is sent again and upserted. The health path answers that the process is up. The status path shows, for each job, the last run, the last error, and lag, from memory built since this process started. [pass 1]

A change to the config file is not applied in place. The operator restarts the process. Secrets stay in the environment. OAuth token refresh for API sources is an open question and is not designed. [pass 1]

## Context and scope

[P5.1](PHASE5_P5.1_SERVE_PROCESS_AND_SCHEDULER.md) owns the process and the schedule. [P5.2](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md) owns backoff and SIGTERM. This unit owns how the process is observed, how configuration changes, and how it is installed so that a reboot or a crash brings it back with the same checkpoints.

## Goals and non-goals

**Goals**

- **G1 —** An operator can tell whether the process is alive, whether it is ready to run jobs, and what each job last did. [pass 1]
- **G2 —** After a machine reboot or a process crash, serve starts again, reads the existing checkpoints, and continues. [pass 1]
- **G3 —** Logs stay structured and secret-free, as in P3.1. [pass 1]

**Non-goals**

- A metrics server, Prometheus, or a UI.
- TLS certificates managed by Orbit, or a reverse-proxy configuration beyond bind and token rules.
- Live config reload.
- An OAuth consent or token-refresh flow (Q7).
- Designing systemd, pm2, or a Windows service as a first-class runtime. They are named as alternatives to Docker.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| HTTP server | Bind address, optional token, the three paths | Health, readiness, and status answers | P5.1 process, P5.2 shutdown |
| Status memory | Last run, last error, and lag since this process started | Those fields on the status path | Job summary lines from P3.1 |
| Logs | Process-level JSON lines | Started, skipped, shutdown, and the existing run lines | P3.1 D1 |
| Deployment notes | Image, restart at boot, volume, stop timeout | Operator instructions in this spec | Docker docs; P5.2 D3 deadline |

## Decisions and rationale

### D1 — Three HTTP paths, little authority

Serve listens on a status port, default 127.0.0.1 port 8081. The bind address may be changed. If the bind is not a loopback address, a token from an environment variable is required, and every request must present it. If the bind is loopback, the token is optional. There is no other auth. The server is started after the process lock is taken and is closed on shutdown. [pass 1]

| Path | Role | When it succeeds | When it fails |
|------|------|------------------|---------------|
| Health | The process is up and the event loop can accept a request | After the listener is open, including during a job failure and during shutdown | Before the listener is open |
| Ready | The process may run jobs | Config is loaded, the state directory is writable, the process is not shutting down | Startup is not finished, the state directory is not writable, or shutdown has begun |
| Status | Last run, last error, and lag per job, plus whether the job is running, scheduled, or manual | Same as health, even when a job is failing | Before the listener is open |

A job failure does not fail health or readiness. That is the isolation in P5.2 D1, visible on the wire. Status is not a probe: orchestrators should use health for liveness and ready for readiness. [pass 1]

Status is held in memory. It is not written into the P1.3 state file. After a restart the fields are empty until each job has run once. Lag is the time since the last successful run ended, and, when the source already exposes one, the source lag from the last summary line (for Postgres, now minus the last watermark). [pass 1]

### D2 — Structured logs, same shape as P3.1

Serve writes JSON lines to stdout, with no logger library (P1.1 D4, P3.1 D1). Each job run still writes batch, retry, and summary lines. Serve adds process lines for start, process-lock conflicts, a skipped locked tick, a backoff, a schedule warning from P5.1 D7, and shutdown. Redaction is unchanged: no secret, DSN, token, or row body at info. Health and ready requests are not logged at info. [pass 1]

### D3 — A config change needs a restart

`orbit serve` reads the config file and the environment once, at start. A later edit to the file is not applied. Changing a schedule, adding a job, or rotating a secret name is done by restarting the process. The new process takes over the process lock after the old one has released it, or after a dead-pid takeover, and loads the same checkpoints. Environment values are only re-read at start, which is why a secret rotation also needs a restart. [pass 1]

Live reload was rejected for v1: a change to a job that is mid-run has no safe mid-flight meaning, and SIGHUP would add a second config path to test. [pass 1]

### D4 — After a reboot or a crash, the process comes back and resumes from the checkpoint

Restart at boot is not something the Node process can do for itself. The supervisor that started it must start at boot, and must start Orbit again. The state directory must be on a disk that survives the reboot. Serve then loads each job's P1.3 file and continues. A batch that was mid-write is sent again. Because every supported table is replay-safe, a re-send does not create a duplicate. [pass 1]

The recommended supervisor is Docker:

- The container is started with the restart policy `unless-stopped`, which starts it again after an exit and after the Docker daemon starts, but not if an operator stopped it by hand (see the [Docker note](indexing/DOCKER_DEPLOYMENT.md)).
- The Docker daemon itself must be enabled to start when the machine boots. If it is not, a reboot leaves Orbit down. Enabling Docker at boot is an operator step on the host, and the exact unit name varies by distribution.
- The state directory, default `.orbit/`, is mounted as a named volume, or another persistent path. Without that volume, a new container has empty checkpoints and re-sends every job from the beginning. Rejects files live under the same directory and follow it.
- Secrets come from the environment or a secret mount, never from the image.

If Docker is not used, the same two rules apply to any alternative: the supervisor must start at boot, and the state directory must be on persistent disk. Alternatives, not designed in detail and not combined with a Docker restart policy, are a systemd service with a restart setting and enabled at boot, pm2 with a startup hook, or a Windows service. Windows stop signalling is an open blocker in [P5.2 B-1](PHASE5_P5.2_FAILURE_BACKOFF_AND_SHUTDOWN.md). [pass 1]

### D5 — The image runs Node as PID 1, with a long enough stop timeout

The shipped image runs `orbit serve` as the main process, in exec form, so the process is PID 1 and receives SIGTERM from docker stop. A shell-form entrypoint would swallow that signal (see the [Docker note](indexing/DOCKER_DEPLOYMENT.md)). [pass 1]

The container stop timeout must be at least 60 seconds, so it outlasts the 45-second shutdown deadline in P5.2 D3. Docker's default on Linux is 10 seconds, which is too short for many batches and would SIGKILL mid-write. The image may also declare a health check against the health path on loopback. A failed health check marks the container unhealthy; it does not by itself restart it. [pass 1]

### D6 — `orbit run` stays available in the image

The same image can run `orbit run`, `orbit check`, or `orbit reset` as a one-off. Those commands use the same mounted state directory and the same environment. They are how an operator runs a manual job, or previews a mapping, without stopping serve, subject to the job lock in P5.1 D3. [pass 1]

## Invariants

- **L1 —** When the bind address is not loopback, every HTTP request is rejected unless it presents the configured token. [pass 1]
- **L2 —** A reboot or a crash does not start the process with empty checkpoints if the state volume was mounted as specified in D4. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q7 | Should Orbit refresh OAuth tokens for API sources, or keep static tokens from the environment only? | Phase 4 designs an internal token or API key from an environment variable, and lists OAuth as a non-goal. Owner has not asked to design a refresh flow | Not designed. Affects long-running Notion or similar jobs whose tokens expire | Owner gate: A keep static tokens, a restart or an env change is how a new token is picked up; B design a refresh flow later, which needs storage for refresh tokens and is out of this phase |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, L1–L2, Q7 | First pass: health, ready and status paths, JSON logs, restart-required config, Docker `unless-stopped` with Docker enabled at boot, a persistent volume, and resume from the checkpoint; systemd, pm2 and Windows service named as alternatives | D1: failing health when a job fails, which would fight isolation and a liveness probe. D3: live config reload, which has no safe meaning mid-run. D4: `always`, which would restart a container the operator had stopped, once Docker itself restarted. D4: `on-failure`, which would not start the container after a clean shutdown and a reboot. D5: relying on HEALTHCHECK to restart a stuck process, which Docker does not do | owner, t442u (persistent server), t443u (restart after the PC reboots); D1–D6 proposed by designer, not reviewed; Q7 open, not designed |
