# What Node does with SIGTERM and SIGINT

**Kind:** module
**Source:** official Node.js process documentation, https://nodejs.org/api/process.html, section Signal events, retrieved 2026-12-01 (Node.js v26.14.0 docs); no local pin, no live probe
**Concerns:** Phase 5 objective: a long-running process that stops safely and resumes from a checkpoint
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** How does a Node process learn it should stop, and what happens if it does not exit on its own?

## Answer in plain language

A Node process on Linux can listen for SIGTERM and SIGINT. Docker stop and systemd stop send SIGTERM to the main process. A keyboard interrupt sends SIGINT. Installing a listener removes Node's default exit for that signal, so the process must exit itself after it has finished shutting down. [S]

SIGKILL cannot have a listener. If the process is still running when the stop deadline ends, the operating system or Docker kills it at once. Any work that was not already written to the checkpoint is lost, and the next start resumes from that checkpoint. [S]

## Why it matters for this project

Orbit must install a SIGTERM listener so a container stop can finish or abandon the current batch without writing a cursor past an unacknowledged row. Because the default exit is then gone, the listener has to end the process. Because SIGKILL cannot be caught, the shutdown work must finish before Docker's stop timeout, which defaults to ten seconds on Linux unless the operator sets it higher. These facts drive P5.2 D3 and P5.3 D5. [I]

## How it works

Take a container whose main process is `orbit serve`. An operator runs docker stop. The daemon sends SIGTERM to that process. Orbit's listener stops starting new runs, waits for the current batch or until its own deadline, writes nothing past the last acknowledgement, releases locks, and exits with code 0. If that takes longer than the stop timeout, Docker sends SIGKILL and the process disappears. The next start loads the same per-job state files and continues. [I]

## Key findings and evidence

- Signal events are emitted when the process receives a POSIX signal. The event name is the uppercase signal name, such as SIGINT or SIGTERM. (Node.js process docs, Signal events.) [S]
- On non-Windows platforms, SIGTERM and SIGINT have default handlers that reset the terminal mode and exit with code 128 plus the signal number. Installing a listener removes that default behaviour. (Same section.) [S]
- Signal events are emitted asynchronously. If the event loop is otherwise empty, Node.js may exit before the listener runs. A server that keeps the event loop alive, such as a listening HTTP server or a timer, does not have this problem while it is running. (Same section.) [S]
- SIGTERM is not supported on Windows. SIGINT from the terminal works on all platforms. SIGKILL cannot have a listener and unconditionally terminates Node.js on every platform. (Same section.) [S]

## Limits and unknowns

Inspected: the Signal events section of the Node.js v26.14.0 process documentation, retrieved 2026-12-01. Not executed: no process was started or signalled in this pass. The docs do not state a recommended shutdown deadline. Windows service stop behaviour is not covered here and is noted as a deployment alternative in P5.3, not designed in detail.

## Research recommendation

**Recommendation:** adapt. Listen for SIGTERM and SIGINT, finish or abandon the current batch, then exit. Do not rely on the default handler.
**Considered:** leaving the default handler, which exits at once and cannot finish a Cosmos request already in flight; catching SIGKILL, which the runtime forbids.
**Why / consequences:** a listener makes a controlled stop possible. The cost is that Orbit must always exit after the listener runs, and the operator must give the process enough stop time.
**Do not copy:** exiting with 128 plus the signal number. A graceful stop of the service is a successful shutdown and should use exit code 0.

## Technical references

### Source documentation

- https://nodejs.org/api/process.html, section Signal events, Node.js v26.14.0 documentation, retrieved 2026-12-01.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Node.js process docs, Signal events, the SIGTERM and SIGINT default-handler paragraph | Why a listener must exit the process itself |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| Same section, SIGKILL and Windows notes | What cannot be handled |

### See also

- [DOCKER_DEPLOYMENT.md](DOCKER_DEPLOYMENT.md), for the SIGTERM then SIGKILL sequence Docker uses on stop, and for restart at boot.
