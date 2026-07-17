# queuectl

A CLI-based background job queue with worker processes, automatic retries with exponential backoff, and a Dead Letter Queue — built on Node.js, TypeScript, and SQLite.

```
$ queuectl enqueue '{"id":"job1","command":"echo hello"}'
✔ Enqueued job "job1"

$ queuectl worker start --count 3
✔ Started 3 workers

$ queuectl status

  Jobs
  STATE        COUNT
  ──────────────────
  pending      0
  processing   1
  completed    12
  failed       1
  dead         2
```

🎥 **Demo video:** [Watch the CLI walkthrough](https://drive.google.com/file/d/1TImc3_v76XTSVoLwWrvmrKyGq_7ArRwj/view)

---

## Highlights

- **No duplicate processing, by construction.** Claiming a job is a single atomic SQL `UPDATE … RETURNING` — two workers can never grab the same job, no matter how unluckily they race.
- **Crash-safe.** Every job claim carries a *lease*. If a worker is `kill -9`-ed mid-job, the lease expires and another worker recovers the job automatically. Every state transition is transactional; there is no window where a crash loses data.
- **Truly graceful shutdown.** `queuectl worker stop` sets a drain flag in the database *and* sends `SIGTERM`. Workers finish their in-flight job, record the result, deregister, and exit.
- **Live configuration.** `queuectl config set backoff-base 3` takes effect on running workers at their next poll — no restart, nothing hardcoded.
- **Full audit trail.** Every attempt of every job is recorded (exit code, stdout, stderr, duration, worker). `queuectl logs <job-id>` shows exactly why a job died.
- **Bonus features:** job timeouts, priorities, delayed/scheduled jobs (`--delay` / `--run-at`), execution metrics in `status`, per-job output logs, structured worker logs.

## Requirements

- Node.js ≥ 20
- macOS or Linux (any POSIX shell; jobs run via `/bin/sh`)

## Setup

```bash
git clone <this-repo> && cd queuectl
npm install
npm run build

# Optional: install the `queuectl` command globally
npm link          # then use `queuectl ...` anywhere
# — or run it without linking:
alias queuectl="node $(pwd)/dist/cli/index.js"
```

All state lives in `~/.queuectl/` (SQLite database + worker logs). Point `QUEUECTL_HOME` elsewhere to run isolated environments — the test suite and demo script do exactly that, so they never touch your real queue.

## Quick start

```bash
queuectl enqueue '{"id":"job1","command":"sleep 2 && echo done"}'
queuectl enqueue '{"id":"oops","command":"not-a-real-command"}'
queuectl worker start --count 3
queuectl status          # watch it work
queuectl dlq list        # "oops" lands here after 3 retries
queuectl dlq retry oops  # give it another chance
queuectl worker stop     # graceful: in-flight jobs finish first
```

## CLI reference

Every command supports `--help`; listing/status commands support `--json` for scripting.

| Command | Description |
|---|---|
| `queuectl enqueue '<json>'` | Add a job. Flags: `--priority`, `--max-retries`, `--timeout <s>`, `--delay <s>`, `--run-at <iso>` |
| `queuectl worker start --count 3` | Start detached worker processes (`--foreground` for a single worker in the terminal) |
| `queuectl worker stop` | Gracefully stop all workers (finish current job, then exit) |
| `queuectl status` | Job counts, active workers, execution metrics |
| `queuectl list --state pending` | List jobs, optionally filtered by state |
| `queuectl dlq list` | Show permanently failed jobs with failure reasons |
| `queuectl dlq retry <job-id>` | Move a dead job back to `pending` with a fresh retry budget |
| `queuectl logs <job-id>` | Per-attempt history: exit codes, durations, stdout/stderr |
| `queuectl config set max-retries 3` | Change configuration (also: `get`, `list`) |

### Configuration keys

| Key | Default | Meaning |
|---|---|---|
| `max-retries` | 3 | Retries before a job moves to the DLQ (per-job override supported) |
| `backoff-base` | 2 | `delay = base ^ attempts` seconds |
| `backoff-cap-seconds` | 3600 | Upper bound on a single retry delay |
| `poll-interval-ms` | 500 | Idle worker polling frequency |
| `job-timeout-seconds` | 0 (off) | Default execution timeout |
| `lease-seconds` | 300 | Lease duration for crash recovery |

## Example session

```
$ queuectl enqueue '{"id":"doomed","command":"no-such-cmd","max_retries":2}'
✔ Enqueued job "doomed"

$ queuectl worker start --count 3
✔ Started 3 workers

$ queuectl dlq list        # a few seconds later
  ID       ATTEMPTS   COMMAND       FAILURE REASON                                     DIED AT
  ─────────────────────────────────────────────────────────────────────────────────────────────
  doomed   3          no-such-cmd   exhausted 2 retries (3 attempts); last error: ex…  2025-…

$ queuectl logs doomed
  Attempt 1 — failed (exit 127, 13ms, worker worker-d6687e, …)
  stderr:
    /bin/sh: no-such-cmd: command not found
  Attempt 2 — failed (exit 127, 18ms, …)
  ...
```

## Architecture

```mermaid
flowchart LR
    CLI["CLI (commander)<br/>enqueue · status · list<br/>dlq · config · logs"] --> Store
    Supervisor["worker start/stop<br/>(supervisor)"] -->|spawns / SIGTERM + drain flag| W1
    subgraph Workers [detached worker processes]
        W1["worker loop<br/>poll → claim → execute → record"]
        W2["worker loop"]
    end
    W1 --> Store[("SQLite (WAL)<br/>jobs · executions · workers · config")]
    W2 --> Store
    CLI -.-> Supervisor
```

- **CLI layer** (`src/cli`) — argument parsing, validation (Zod), and presentation only. No business logic.
- **Domain layer** (`src/storage`, `src/retry`, `src/config`) — `JobStore` owns every state transition; each one is a single SQL statement or transaction.
- **Worker layer** (`src/worker`) — the poll→claim→execute loop, the shell executor, and the process supervisor.
- **One shared SQLite database** in WAL mode is the coordination point for every process. There is no daemon: workers are plain detached processes, which keeps the system simple and each part independently testable.

### Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue
    pending --> processing: worker claims (atomic UPDATE + lease)
    processing --> completed: exit code 0
    processing --> failed: non-zero exit / timeout (attempts ≤ max_retries)
    processing --> pending: lease expired (worker crashed)
    failed --> processing: backoff elapsed, re-claimed
    failed --> dead: retries exhausted
    dead --> pending: dlq retry
    completed --> [*]
```

### How duplicate processing is prevented

Claiming is one atomic statement:

```sql
UPDATE jobs SET state='processing', locked_by=:worker, lease_expires_at=:lease
WHERE id = (SELECT id FROM jobs
            WHERE state IN ('pending','failed') AND run_at <= :now
            ORDER BY priority DESC, run_at, created_at LIMIT 1)
RETURNING *;
```

SQLite serializes writers, so of two racing workers, one claims the job and the other's `UPDATE` matches zero rows. There's no read-then-write gap to exploit — the test suite includes a claim-contention test and the e2e script verifies each job executed exactly once across 3 worker processes.

### How retries survive restarts

A failed job stores its next eligible time directly in `run_at` (`now + backoff`). There is no in-memory timer to lose: whenever any worker polls — today or after a reboot — due jobs are simply the ones with `run_at <= now`.

## Testing

```bash
npm test          # 34 unit + integration tests (vitest)
npm run demo      # end-to-end: all 5 assignment scenarios against a real
                  # multi-process run in an isolated QUEUECTL_HOME
```

The unit/integration tests cover: backoff math, atomic claiming under contention, priority/delay ordering, retry→DLQ transitions, DLQ retry, lease recovery after a simulated crash, persistence across a database reopen, config validation, executor edge cases (exit codes, command-not-found, stderr capture, timeouts), duplicate-ID rejection, and full worker loops including graceful shutdown mid-job.

## Assumptions & trade-offs

- **SQLite over Redis/Postgres.** The assignment calls for a self-contained CLI tool. SQLite (WAL mode) gives real ACID transactions, atomic multi-process claims, and zero external dependencies. Trade-off: writers are serialized, which is irrelevant at CLI scale but would need revisiting at ~thousands of jobs/sec.
- **Polling over pub/sub.** Workers poll every 500 ms (configurable). Simple, robust, restart-safe; costs at most one poll interval of latency.
- **Detached processes over a daemon.** `worker start` spawns independent processes and exits. No supervisor to babysit; `worker stop` coordinates via DB flag + signal. Trade-off: no automatic worker respawn on crash — but jobs themselves are protected by leases.
- **Interrupted attempts don't count.** If a worker dies mid-job, the recovered job keeps its attempt count — the job didn't fail, the worker did.
- **Captured output is truncated at 64 KiB** per stream to keep the database compact.
- **Commands run via `/bin/sh`** with the worker's privileges — standard for a job runner; don't enqueue untrusted input.

## Project structure

```
src/
  cli/            commander setup, commands/, table & color output
  config/         config registry + store (validated, DB-backed)
  core/           domain types, errors, paths
  logging/        pino worker loggers
  retry/          backoff policy (delay = base ^ attempts)
  storage/        db bootstrap/migrations, JobStore, WorkerRegistry
  worker/         worker loop, shell executor, process supervisor
tests/            vitest suites (unit + integration)
scripts/demo.sh   asserting e2e walkthrough of all required scenarios
design.md         deeper architecture & concurrency notes
```
