# P8.6 Workers, scheduling from the database, and ECS deployment

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.1, P5.1 to P5.3. Amends P5.1 (scheduler source), P5.3 (restart rule, health) by listing.

## Design explained

`orbit worker` replaces `orbit serve` in service mode. Instead of loading a YAML file at start, it asks Postgres which jobs are due, takes a lease on each, runs it with the existing run loop, and writes the result. Any number of workers can run; a lease keeps one run per job. Config changes need no restart: the next claim reads the new version.

## Decisions

### D1 — Claiming due jobs

Every few seconds (default 5 s, jitter) a worker runs, in one statement, `select ... from orbit.jobs where enabled and next_run_at <= now() and not leased order by next_run_at for update skip locked limit N`, inserts the lease (`holder`, `expires_at = now() + 60s`) and a `runs` row, and returns the jobs. `next_run_at` is computed from the job's interval or cron (P5.1 rules, tenant timezone) at the end of each run from the scheduled time, not from the finish, so a long run does not drift the schedule; a missed window while no worker ran produces one run, not a backlog. Manual jobs have no `next_run_at`; `POST /jobs/{name}/runs` inserts a `runs` row in status `queued` that a worker also claims.

### D2 — Leases replace the pid lock and the run lock

The lease is renewed every 20 s by the run that holds it. If the worker dies, the lease expires and the job is claimable again; the run resumes from the Postgres checkpoint (P8.1 D4), and the dead run's row is closed as `abandoned`. Because every sink operation is repeatable (P6.5), a run that was cut off and a replacement overlapping for a short time cannot corrupt a checkpoint: the checkpoint write is `update ... where lease holder = me`, and a worker that lost its lease aborts its run at the next batch boundary.

### D3 — Concurrency and fairness

Per worker `ORBIT_WORKER_CONCURRENCY` (default 4) runs at once. Per tenant `limits.max_concurrent_runs` (default 2) so one host application's syncs cannot starve the operator's jobs; the claim query orders by tenant round-robin (least recently claimed tenant first). Backoff after failure follows P5.2 and is stored on the job (`failure_count`, `next_run_at`).

### D4 — Supabase connection modes `[unverified]`

Workers use a **direct or session-mode connection** (Supabase's pooler on port 5432, or the direct host), because they use session features: advisory locks, long transactions for `skip locked`. The API may use the **transaction-mode pooler** (port 6543) if it uses no session state; prepared statements must then be off in `pg`. Connection counts are small and fixed: pool size 5 per API task, 1 plus concurrency per worker. Supabase's direct host may be IPv6 only; ECS tasks need IPv6 or must use the pooler, which is a deploy check (Q7).

### D5 — ECS layout

| Piece | Setup |
|---|---|
| Image | The existing `Dockerfile` (no build step); one image, the command picks the role. |
| `orbit-api` service | Fargate, 2 tasks, behind an ALB; `/healthz` for the target group, `/readyz` for the deploy circuit breaker; public listener only for `/connect/*` and `/v1/*`, TLS terminated at the ALB. |
| `orbit-worker` service | Fargate, 1 to N tasks, no inbound; autoscale on `runs queued` and on lag of `next_run_at` (a CloudWatch metric the worker publishes with EMF log lines); `stopTimeout` 120 s. |
| `orbit-migrate` task | One-off run task in the deploy pipeline before service updates. |
| Secrets | `DATABASE_URL`, `ORBIT_TOKEN_KEYS`, provider client secrets via the task definition's `secrets` from AWS Secrets Manager; nothing in the image or the repo. |
| Logs | JSON to stdout, `awslogs` to CloudWatch; the run's own record is in `run_events`. |
| Network | Tasks in private subnets with egress through a NAT (they call out to providers and to Supabase); the Supabase project allows the NAT's addresses `[unverified]`. |

### D6 — Graceful stop

On `SIGTERM` (ECS sends it, then `SIGKILL` after `stopTimeout`), a worker stops claiming, signals its runs to finish the current batch (P5.2), releases or lets lapse its leases, and exits. A batch that cannot finish in time is abandoned without moving the checkpoint. Health: the worker serves `/healthz` on a small port, failing when its database loop has not succeeded for 60 s.

## Open points

- A scheduled maintenance worker task (retention, key re-seal sweep, daily account check from P6.6 D5) runs as one more claimed job type with its own lease, so it needs no extra service.
- Whether to add `LISTEN/NOTIFY` for instant `queued` pickup; polling at 5 s is enough for v1.
