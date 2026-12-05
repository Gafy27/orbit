# P8.3 CLI as an API client, and `orbit apply`

Status: DRAFT (pass 1, 2026-12-05). Not reviewed. No D is BINDING.
Depends on: P8.2. Amends P1.1 D2 and D3 (commands, config location) by listing.

## Design explained

In service mode the YAML is not read by the server from disk. The operator runs `orbit apply -f jobs.yaml`; the CLI parses and validates it locally with the same schema, sends it to `POST /v1/apply`, and the service stores each resource in Postgres. From then on the workers run the stored version. This is the Kubernetes and Pipedream-CLI model: files are the source of truth for humans, the database is the source of truth for the runner.

## Decisions

### D1 — Commands

| Command | Does |
|---|---|
| `orbit login --url URL` | Stores the API URL and key in `~/.config/orbit/credentials` (mode 600); the key can also come from `ORBIT_API_KEY`, which wins. |
| `orbit apply -f FILE... [--dry-run] [--prune --project NAME]` | Validates, shows the plan, applies. Exit 2 on invalid input, 1 on a server failure. |
| `orbit diff -f FILE` | Plan only, as a diff against the stored version. |
| `orbit get jobs\|connections\|secrets\|runs\|accounts [NAME]` | Lists or shows; `-o yaml` exports a manifest without secret values. |
| `orbit delete KIND NAME` | Deletes after `--yes`. |
| `orbit secret set NAME [--from-env VAR \| --from-file F \| --stdin]` | Writes a secret value; never takes the value as an argument (it would land in shell history). |
| `orbit run JOB [--dry-run] [--wait]` | Starts a run through the API and streams its events. In file mode, runs locally as today. |
| `orbit logs RUN\|JOB [--follow]` | Streams run events. |
| `orbit check`, `orbit discover`, `orbit reset` | Same names as today; against the API when logged in, local when given `--local` or `-c FILE`. |
| `orbit api`, `orbit worker`, `orbit migrate` | The service roles (P8.6). |

Local mode is selected by `--local` or by the absence of credentials plus the presence of `orbit.config.yaml`, so existing users see no change.

### D2 — The manifest

A multi-document YAML file. Each document has `kind` (`Secret` is not allowed in a manifest, see D3), `name`, `spec`:

```yaml
kind: Connection
name: cosmos_prod
role: destination
spec: { type: cosmos, base_url: https://cosmos.example.com, org: acme, key: { secret: cosmos_key } }
---
kind: Job
name: workspaces
labels: { project: core }
spec:
  interval: 30m
  source: { connection: app_db, table: public.workspaces, key: [id] }
  target: { connection: cosmos_prod, table: workspaces }
```

The existing single-file format (`jobs:` list with inline `source` and `target`) is accepted by `apply` too: the CLI converts each job to a Job document with inline connections, so a current `orbit.config.yaml` can be applied unchanged apart from its `_env` fields (D3).

### D3 — `_env` fields in applied files

A field ending in `_env` names an environment variable of the machine that runs a worker, which is meaningless for a remote service. `apply` rejects them with a message that says which field and what to use instead (`key: { secret: NAME }`). `orbit apply --secrets-from-env` is a migration helper: for each `_env` field, it reads the variable locally, uploads it as a secret named after the variable, and rewrites the reference. It is explicit, and it prints the secret names (never values).

### D4 — Plan output and exit codes

The plan lists `create`, `update` (with a field-level diff of the spec, secrets shown as references), `unchanged` and `delete` (with `--prune`). Applying an unchanged spec does not bump the version, so a repeated `apply` is a no-op. A job's spec hash includes referenced connection versions only for display; a connection change takes effect on the next run.

### D5 — Safety

`--prune` only deletes resources whose `labels.project` equals `--project`, so two teams applying separate files cannot delete each other's jobs. Without `--project`, `--prune` is refused.
