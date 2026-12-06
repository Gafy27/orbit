# P8.3 CLI as an API client, and `orbit apply`

Status: DONE (pass 2, 2026-12-06). Not reviewed. No D is BINDING.
Depends on: P8.2. Amends P1.1 D2 and D3 (commands, config location) by listing.

## Design explained

In service mode the operator keeps YAML as the authoring format. `orbit apply -f jobs.yaml` validates the file locally with the zod schema from `src/config.ts`, sends it to `POST /v1/apply`, and the service stores it. Workers run the stored version. Files are for humans; Postgres is what the runner reads.

## Decisions

### D1 — Commands

| Command | Does |
|---|---|
| `orbit login --url URL` | Stores the URL and key in `~/.config/orbit/credentials` (mode 600). `ORBIT_API_KEY` overrides the file. |
| `orbit apply -f FILE... [--dry-run]` | Validates, shows the plan, applies. `--dry-run` plans and writes nothing. Exit 2 on invalid input, 1 on a server failure. |
| `orbit get KIND [NAME]` | `KIND` is `jobs`, `connections`, `integrations`, `secrets`, `runs` or `accounts`. `-o yaml` exports a manifest without secret values. |
| `orbit delete KIND NAME --yes` | Deletes one resource. |
| `orbit secret set NAME [--from-env VAR \| --from-file F \| --stdin]` | Writes a secret value. The value is never an argument, so it stays out of shell history. |
| `orbit run JOB [--wait]` | Queues a run. With `--wait`, streams its events. |
| `orbit logs RUN \| JOB [--follow]` | Prints run events. `--follow` polls every 2 s. |
| `orbit check`, `orbit discover`, `orbit reset` | Same as today. Against the API when logged in, local with `--local`. |
| `orbit api`, `orbit worker`, `orbit migrate` | The service roles (P8.6). |

Mode: if credentials exist (`ORBIT_API_KEY` or the credentials file), commands go to the API. `--local` forces file mode. Every command prints the mode it used, so a file-mode run is never mistaken for a service run.

### D2 — The manifest

A multi-document YAML file. Each document has a `kind` (`Connection`, `Integration` or `Job`), a `name` and a `spec`:

```yaml
kind: Connection
name: cosmos_prod
role: destination
spec: { type: cosmos, base_url: https://cosmos.example.com, org: acme, key: { secret: cosmos_key } }
---
kind: Job
name: workspaces
spec:
  interval: 30m
  source: { connection: app_db, table: public.workspaces, key: [id] }
  target: { connection: cosmos_prod, table: workspaces }
```

There is one format. The file-mode `jobs:` layout is not converted. It has a different shape, and `orbit.config.yaml` keeps working in file mode. Gabriel is the only operator in v1, so rewriting the file by hand once is cheaper than building a converter.

### D3 — `_env` fields

`apply` rejects any field ending in `_env`, and the error names the field and the replacement (`{ secret: NAME }`). The operator moves each value with `orbit secret set NAME --from-env VAR`, which reads the variable on the operator's machine and sends it once. Nothing rewrites the file automatically.

### D4 — Plan and idempotence

The plan lists `create`, `update` (a field-level diff, with secrets shown as references only) and `unchanged`. An unchanged spec is a no-op, detected by `spec_hash`. A connection change takes effect at the next run; no job needs re-applying for it.

No prune in v1. Deleting is `orbit delete`, explicit and per resource (Q3).
