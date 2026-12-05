# Orbit

Orbit is a small sync service. It reads data from a source, such as a database table, an object-storage bucket, an HTTP
API or a cloud folder, and writes it to a destination, such as an HTTP endpoint or a versioned file store. You describe each
sync as a **job** in one YAML file. Orbit runs the jobs once when you ask it to, or on a schedule as a long-running
service.

What it gives you:

- **Incremental sync.** A job keeps a checkpoint of what it has already sent, so a later run sends only what changed.
  A checkpoint moves only after the destination has confirmed the batch. A failed run resumes from the last confirmed
  batch.
- **Dry runs.** `run --dry-run` shows the requests a real run would make and writes nothing.
- **Scheduling.** Each job can run on an interval (`30m`, `1h`), a cron expression, or only when you start it.
- **Secrets stay out of the config.** The config names environment variables. It never holds a secret.
- **Structured logs.** Every run prints one JSON summary line per job, with counts, duration and an exit code.

Orbit runs TypeScript directly, so the Docker image needs no build step.

## Requirements

- Node.js with native TypeScript type stripping. The code is developed and tested on Node 26.
- npm, for installing dependencies.
- Docker, optional, for running Orbit as a service.

## Quick start

```bash
git clone <this repository> orbit
cd orbit
npm ci

# create .env with the variables your config names (see "Secrets" below)
node --env-file=.env src/orbit.ts check my_job     # validate a job without writing data
node --env-file=.env src/orbit.ts run --dry-run my_job   # show what a run would send
node --env-file=.env src/orbit.ts run my_job       # run it once
```

Orbit reads its configuration from `orbit.config.yaml` in the current directory by default. Override the paths with
environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORBIT_CONFIG` | `orbit.config.yaml` | The job file. |
| `ORBIT_STATE_DIR` | `.orbit` | Checkpoints, rejected-row logs, work files and encrypted accounts. |
| `ORBIT_TOKEN_KEYS` | none | A JSON array of `{"kid": "...", "key": "..."}`; each key is 32 random bytes, base64-encoded, and encrypts stored accounts. The first key encrypts; the others only decrypt. To rotate, put a new key first and keep the old one: each account is sealed under the new key on its next save, and an idle one is saved by the daily check under `orbit serve`. Then remove the old key. Required for `orbit auth` and for any job that reads with an account. Create a key with `openssl rand -base64 32`. |

## Commands

```
orbit check   [JOB...]            validate jobs and their connections, without writing data
orbit run     [--dry-run] [JOB...] run jobs once; --dry-run shows the requests without sending them
orbit discover [JOB...]           list the collections a source offers; reads configuration only
orbit serve   [JOB...]            run scheduled jobs continuously (the long-running service)
orbit reset   JOB --yes           delete a job's checkpoint so its next run starts from the beginning
orbit auth    CREDENTIAL          grant access to a provider once, through a browser consent screen
```

With no job names, a command applies to every job in the config.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Done. |
| `1` | A run failed, for example a source or destination error, or a rejected row over the limit. |
| `2` | Bad configuration or usage. |
| `3` | The job is already running, under `run` or `serve`. |

## Configuration

The config is one YAML file. It has three top-level keys, plus optional defaults:

```yaml
timezone: UTC              # used to read cron expressions
default_interval: 30m      # default schedule for jobs that set neither interval nor schedule
integrations: {}           # OAuth clients, named here and consented to with `orbit auth INTEGRATION`
jobs:
  - name: customers
    source:
      type: postgres
      dsn_env: SOURCE_DATABASE_URL
      table: public.customers
      watermark: updated_at
      key: [id]
    target:
      type: http
      url: https://api.example.com/v1/customers
      auth: { kind: bearer, token_env: EXAMPLE_API_TOKEN }

  - name: daily_exports
    schedule: "0 2 * * *"     # cron: minute hour day-of-month month day-of-week
    source: { type: s3, bucket: example-exports, prefix: daily/, format: csv }
    target: { type: http, url: https://api.example.com/v1/imports }

  - name: on_demand
    manual: true              # never scheduled; only `orbit run on_demand` starts it
    source: { type: postgres, dsn_env: SOURCE_DATABASE_URL, table: public.customers, key: [id] }
    target: { type: http, url: https://api.example.com/v1/customers }
```

This example is valid, and Orbit loads it without errors.

### Job fields

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | required | A plain identifier: letters, digits, `.`, `_` and `-`. It names the state files. |
| `source` | required | The connector to read from, and its settings. |
| `target` | required | The connector to write to, and its settings. |
| `mapping` | none | Renames columns from source to target. |
| `collections` | the source's first | Which collection to sync, and where it goes. |
| `batch_size` | `1000` | Rows per batch. |
| `max_rejects_per_run` | `0` | Rows a run may skip before it fails. `0` fails on the first rejected row. |
| `interval` | from defaults | How often to run, such as `30s`, `5m`, `1h` or `1d`. |
| `schedule` | from defaults | A five-field cron expression. |
| `manual` | `false` | `true` means the scheduler never runs the job. |

A job sets at most one of `interval` or `schedule`. A manual job sets neither. Set `default_interval` or
`default_schedule` at the top level to cover every job that sets neither.

### Secrets

Orbit never reads secrets from the config file. Any field whose name ends in `_env` holds the **name** of an
environment variable, and Orbit reads the value from there. Examples are `dsn_env`, `token_env` and `key_env`. A job that
names a variable that is not set fails before it reads anything.

Put the values in a `.env` file and load it with `node --env-file=.env` or Docker Compose. Keep `.env` out of version
control. Orbit's `.gitignore` already does this.

### Connectors

Each connector is selected by its `type`. The connector modules live in `src/sources` and `src/destinations`.

| Kind | Types | Reads or writes |
| --- | --- | --- |
| Source | `postgres` | A table or view. Uses a watermark column for incremental reads, or re-reads the table when there is none. |
| Source | `s3` | Objects in an S3-compatible bucket, in `csv` or `jsonl` format. |
| Source | `api` | Records from an HTTP API, read through a connector with its own settings. |
| Source | `gdrive` | A cloud folder or shared drive, read through a stored OAuth grant. Read-only. |
| Source | `gmail` | A mailbox, or the messages a search selects, read through a stored OAuth grant. One row per message. Full refresh. |
| Destination | `http` | Sends records to an HTTP endpoint, with retries, idempotency and configurable success codes. |
| Destination | (table API, file store) | Connectors for a table-based API and for a versioned file store. Each has its own settings, documented in its module. |

A connector's settings are checked when the config loads. A typo or an unknown key is a configuration error, reported
before any run starts. Run `orbit check` after every change.

## How a run works

1. Orbit loads the config and checks that every environment variable the job names is set.
2. It reads the job's checkpoint from the state directory.
3. It reads the source from that checkpoint, batch by batch.
4. It sends each batch to the destination. A destination that cannot accept a row or file reports it, and Orbit records
   it as rejected.
5. Once the destination confirms a batch, Orbit saves the new checkpoint.
6. It prints one summary line for the job, with the row counts, retries, duration and exit code.

A run that fails part-way keeps the checkpoint from its last confirmed batch, so the next run resumes from there.

Some destinations have limits, such as a maximum size per item. An item over the limit is rejected. The run then exits
with code `1`, and the item is tried again on the next run.

## Running as a service

`orbit serve` runs every job that has a schedule, and skips manual jobs. It takes a lock in the state directory, so only
one `serve` can run for a given state directory. Start-up staggers the first runs by up to 30 seconds, so jobs do not all
reach their destinations at once.

Use `serve` with a process supervisor or with Docker. It is designed to keep running until it is stopped, and a stop
releases the job locks. Use `orbit run` for one-off work. A scheduled run and a manual run of the same job never overlap.

## Deployment with Docker

The repository includes a `Dockerfile` and a `compose.yaml`. The image runs `orbit serve` as its main process. It does
not need a build step.

### 1. Prepare a deployment folder

Keep the config and the state outside the source checkout, so the container can write its state:

```bash
mkdir -p ~/orbit-deploy/state
cp orbit.config.yaml ~/orbit-deploy/
cp .env ~/orbit-deploy/.env       # optional: or set the variables in your shell
```

Docker cannot bind-mount some filesystems, including certain FUSE mounts. If your checkout is on one, use a separate
folder like this.

### 2. Name the variables the container needs

The `environment:` section of `compose.yaml` passes in only the variables the config names. Edit that list to match your
config. Compose reads `.env` for interpolation, and an unset variable stops the container from starting.

### 3. Start the service

```bash
ORBIT_HOME=~/orbit-deploy docker compose up -d --build
docker compose logs -f orbit
```

`ORBIT_HOME` points at the deployment folder from step 1. It defaults to `/home/<user>/orbit-deploy` in the compose file,
so set it explicitly on other machines.

### Keeping it running

- **Restart policy.** `restart: unless-stopped` starts the container again after a crash or a reboot. It does not start a
  container you stopped by hand.
- **Docker at boot.** The Docker service must be enabled to start at boot. If it is not, no restart policy can bring
  Orbit back after a reboot.
- **Stop timeout.** `docker stop` sends `SIGTERM` and waits 10 seconds by default before it kills the process. A batch can
  take longer, so set `stop_grace_period: 60s` on the service.
- **Persistent state.** Keep the state folder on the host, mounted at `/app/state`. Without it, a restarted container
  starts with no checkpoints and re-sends everything.
- **Permissions.** The container runs as the `node` user. Make sure that user can write to the mounted state folder.
- **Networking.** The compose file uses host networking, so a destination on the host's loopback address is reachable.
  Remove `network_mode: host` if your destinations are reachable another way.

Check the service with `docker compose ps` and `docker compose logs`, and check the schedule with the JSON summary lines.

### Without Docker

Run the same command under a process supervisor such as systemd, from the deployment folder:

```bash
node --env-file=.env /path/to/orbit/src/orbit.ts serve
```

Set `ORBIT_CONFIG` and `ORBIT_STATE_DIR` to the deployment paths. Docker is the setup the repository includes.

## Integrations and OAuth accounts

Some sources read with a person's grant from a provider, not with a static key. Declare the OAuth client (an integration) in the config:

```yaml
integrations:
  drive:
    provider: google
    client_id_env: GOOGLE_CLIENT_ID
    client_secret_env: GOOGLE_CLIENT_SECRET
    scopes: [https://www.googleapis.com/auth/drive.readonly]
```

Then consent once, on a machine with a browser. This creates the account `local:drive`, and a source names it with `account: local:drive`:

```bash
node --env-file=.env src/orbit.ts auth drive
```

Orbit stores the account encrypted in the state directory, renews its access token itself, and checks each account once a day under `orbit serve`. A refused refresh marks the account dead: its jobs fail with class `auth` and say how to reconnect; the others keep running. Set `ORBIT_TOKEN_KEYS` first. Notion is the other provider (`provider: notion`, with `client_secret_env`); it has no scopes.

A Gmail source reads with its own integration. `gmail.readonly` is a restricted scope, so the integration stays personal (the default audience):

```yaml
integrations:
  mail:
    provider: google
    client_id_env: GOOGLE_CLIENT_ID
    client_secret_env: GOOGLE_CLIENT_SECRET
    scopes: [https://www.googleapis.com/auth/gmail.readonly]
jobs:
  - name: inbox
    source: { type: gmail, account: local:mail, query: "in:inbox -category:promotions" }
    target: { type: cosmos, base_url: http://127.0.0.1:8080, org: rift, table: mail }
```

`orbit auth mail` consents once and creates `local:mail`. Each message is a row keyed by `id`, with `date`, `from`, `to`, `cc`, `subject`, `labels`, `snippet`, `body_text` (plain text, or the HTML with its markup removed), `attachments` (file names only) and `size_bytes`. Every run reads the whole selection, one request per message, so keep the schedule long: the source's floor is 60 seconds.
Keep the state directory private.

## Operating notes

- **Check before you run.** `orbit check` validates the config and the connections without writing data.
- **Dry-run before a first real run.** `orbit run --dry-run` shows the requests a run would make.
- **Start a job over.** `orbit reset JOB --yes` deletes the job's checkpoint. The next run then reads the whole source again.
  Use it deliberately.
- **Rejected rows.** Rejected rows are written to a log under the state directory, one JSON line each.
- **Logs.** Every line is JSON. Filter on `event` to find summaries, retries, warnings and failures.

## Development

```bash
npm ci
npm test              # node:test, run with Node's type stripping
npm run typecheck     # tsc --noEmit; type errors are not caught by npm test
```

Layout:

- `src/orbit.ts`: the entry point.
- `src/cli.ts`: the commands and exit codes.
- `src/config.ts`: the config schema and loader.
- `src/jobs.ts`: the run loop, checkpoints and the summary line.
- `src/serve.ts`: the scheduler.
- `src/sources/`, `src/destinations/`: the connectors.
- `test/`: the tests. They use fake servers for the HTTP connectors.
- `phases/`: the design record. Each phase document explains a decision and the reasons behind it.
