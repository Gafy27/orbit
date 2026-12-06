# P8.6 Workers, scheduling from the database, and ECS deployment

Status: DRAFT (pass 2, 2026-12-06). Not reviewed. No D is BINDING.
Depends on: P8.1, P5.1 to P5.3. Amends P5.1 (scheduler source), P5.3 (restart rule) by listing.

## Design explained

`orbit worker` replaces `orbit serve` in service mode. Instead of loading a YAML file at start, it asks Postgres which jobs are due, takes a lease on each, runs each with the existing run loop, and writes the result. Any number of workers can run, and a lease keeps one run per job. Config changes need no restart: the next claim reads the new spec.

## Decisions

### D1 — Claiming due jobs

Every few seconds (default 5 s, with jitter) a worker runs one statement: `select ... from orbit.jobs where enabled and next_run_at <= now() and not leased order by next_run_at for update skip locked limit N`. It inserts a lease (`holder`, `expires_at = now() + 60s`) and a `runs` row for each job it gets. `next_run_at` is computed at the end of each run from the scheduled time, not from the finish, so a long run does not drift the schedule. A missed window while no worker ran produces one run, not a backlog. Cron is evaluated in UTC. Manual runs (`POST /v1/jobs/{name}/runs`) insert a `runs` row in status `queued`, which a worker claims the same way. The daily account check (P6.6 D5) is a job of a reserved kind, claimed the same way, so it needs no separate service.

### D2 — Leases replace the pid lock and the run lock

The run that holds a lease renews it every 20 s. If the worker dies, the lease expires and the job is claimable again. The new run resumes from the Postgres checkpoint (P8.1 D4), and the dead run's row is closed as `abandoned`. Sink operations are repeatable (P6.5), so a short overlap cannot corrupt a checkpoint. The checkpoint write is conditional on the lease (`where holder = me`), and a worker that lost its lease aborts at the next batch boundary.

### D3 — Concurrency

Each worker runs up to `ORBIT_WORKER_CONCURRENCY` jobs at once (default 4). There is no per-tenant fairness in v1: one operator and a few host applications. Add it when a host actually starves another. Failure backoff follows P5.2 and is stored on the job (`failure_count`, `next_run_at`).

### D4 — Supabase connection modes `[unverified]`

Workers use the direct or session-mode connection (port 5432). They hold session state (the lease and the long transactions around `skip locked`). The API may use the transaction-mode pooler (port 6543) with prepared statements off in `pg`. Pool size is a setting, default 5 per task. Deploy check: ECS tasks need IPv6 to a direct host, or must use the pooler (Q7).

### D5 — ECS layout

| Piece | Setup |
|---|---|
| Image | The existing `Dockerfile`; one image, the command picks the role. |
| `orbit-api` service | Fargate, 2 tasks, behind an ALB. `/healthz` for the target group, `/readyz` for the deploy circuit breaker. TLS at the ALB. |
| `orbit-worker` service | Fargate, 1 task to start, no inbound. Scale by hand; autoscaling waits until there is a queue to scale on. `stopTimeout` 120 s. |
| `orbit-migrate` task | One-off task in the deploy pipeline, before service updates (P8.1 D6). |
| Secrets | `DATABASE_URL`, `ORBIT_TOKEN_KEYS` and provider client secrets come from AWS Secrets Manager through the task definition. Nothing in the image or the repo. |
| Logs | JSON to stdout, `awslogs` to CloudWatch. The run's own record is `run_events`. |
| Network | Private subnets with NAT egress to providers and to Supabase. |

### D6 — Graceful stop and failure exit

On `SIGTERM` (ECS sends it, then `SIGKILL` after `stopTimeout`), a worker stops claiming, lets the current batch of each running job finish within `stopTimeout` (P5.2), releases its leases and exits. A batch that does not finish is abandoned without moving its checkpoint. If the claim loop has failed for 60 s, the worker exits non-zero and ECS replaces it. No health port: nothing probes it.
