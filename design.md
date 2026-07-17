# queuectl — Design Notes

This document explains the *why* behind the implementation. The README covers usage; this covers architecture, concurrency, and failure recovery.

## 1. Shape of the system

queuectl is deliberately **daemonless**. There are only two kinds of processes:

1. **Short-lived CLI invocations** (`enqueue`, `status`, `dlq`, …) that read/write the database and exit.
2. **Worker processes**, spawned detached by `worker start`, each running the same poll→claim→execute loop.

The single SQLite database is the *only* coordination mechanism. No sockets, no IPC, no lock files. Anything a process needs to tell another process goes through a table with a well-defined meaning. This has a pleasant consequence: every feature is testable by calling plain functions against a database file, and every cross-process behavior is observable with `sqlite3 ~/.queuectl/queuectl.db`.

```
┌──────────────┐   spawn/detach   ┌────────────────────┐
│ queuectl CLI │ ───────────────▶ │ worker processes   │
│ (short-lived)│                  │ (poll→claim→exec)  │
└──────┬───────┘                  └─────────┬──────────┘
       │            SQLite (WAL)            │
       └──────────────┬─────────────────────┘
                      ▼
     jobs · executions · workers · config
```

## 2. Storage model

Four tables:

| Table | Purpose |
|---|---|
| `jobs` | One row per job: state machine fields, scheduling (`run_at`), locking (`locked_by`, `lease_expires_at`), failure info |
| `executions` | Append-only audit log: one row per attempt with exit code, stdout/stderr, duration, worker id |
| `workers` | Worker registry: pid, state (`running`/`draining`/`stopped`), heartbeat, current job |
| `config` | Key/value settings, validated by a typed registry with defaults |

Pragmas: `journal_mode=WAL` (readers don't block writers), `synchronous=NORMAL` (safe with WAL), `busy_timeout=5000` (writers queue politely instead of erroring), `foreign_keys=ON`.

Timestamps are epoch milliseconds everywhere internally; ISO-8601 only at the presentation edge.

The claim hot path is covered by `idx_jobs_claim (state, run_at, priority DESC, created_at)`.

## 3. Concurrency: why duplicate execution is impossible

The classic job-queue bug is the read-then-write race: worker A `SELECT`s a pending job, worker B `SELECT`s the same job, both `UPDATE` it. queuectl avoids the race by never separating the read from the write:

```sql
UPDATE jobs
SET state='processing', locked_by=:worker, lease_expires_at=:now+lease, ...
WHERE id = (SELECT id FROM jobs
            WHERE state IN ('pending','failed') AND run_at <= :now
            ORDER BY priority DESC, run_at, created_at LIMIT 1)
RETURNING *;
```

SQLite executes the whole statement under a single write lock. Two concurrent claimers serialize; the second one's subquery no longer finds the job in a claimable state and its `UPDATE` affects zero rows. There is nothing to get right at the application level — the database is the mutex.

Multi-statement transitions (record execution + update job) run inside `BETTER-SQLITE3` transactions, so a crash between the two writes cannot produce inconsistent state.

**Verification:** `tests/job-store.test.ts` interleaves five claimers over twenty jobs; `tests/worker.test.ts` runs two live workers over ten jobs and asserts exactly one execution per job; `scripts/demo.sh` does the same across three real OS processes.

## 4. Leases: surviving worker crashes

A `processing` job with no live worker would be stuck forever. Instead of trusting workers to always clean up (they can be SIGKILLed), every claim writes a **lease expiry**. Each worker, on every poll, first runs:

```sql
UPDATE jobs SET state='pending', locked_by=NULL, ...
WHERE state='processing' AND lease_expires_at < :now;
```

So the system heals itself: any surviving worker recovers orphaned jobs. Design choice: a recovered job's `attempts` counter is *not* incremented — the job didn't fail, its worker did, and burning retry budget on infrastructure failures would eventually DLQ perfectly good jobs.

The lease (default 300 s) bounds how long a job can be stuck; long-running jobs should either finish within the lease or the lease should be raised via config.

## 5. Retry & backoff

On a failed execution (non-zero exit, spawn error, signal, or timeout), inside one transaction:

1. Append the execution record (audit trail).
2. `attempts += 1`.
3. If `attempts > max_retries` → `state='dead'`, store a human-readable `failure_reason`.
4. Else → `state='failed'`, `run_at = now + base^attempts` seconds (capped by `backoff-cap-seconds`).

The crucial detail is step 4: **the retry schedule is data, not a timer.** A `failed` job with `run_at` in the future is simply not claimable yet. Kill every process, reboot the machine, start one worker a week later — the backoff still holds, because "due" is a property of the row.

## 6. Worker lifecycle & graceful shutdown

```
register → loop:
  read config (fresh each iteration → live reconfiguration)
  recover expired leases
  claim next due job ── none → heartbeat, sleep(poll), check drain flag
  execute via /bin/sh (capture stdout/stderr/exit code, optional timeout)
  complete OR fail-with-backoff OR move-to-DLQ  (transactional)
  heartbeat, check drain flag
on stop: finish current job → mark stopped → exit
```

`worker stop` is belt-and-braces:

- Sets `state='draining'` on every running worker **in the database** — reliable even if the process is unreachable, and immune to PID reuse.
- Sends `SIGTERM` to each recorded pid — so idle workers wake immediately instead of noticing the flag on their next poll.

Both paths set the same `stopping` flag inside the worker; the loop only checks it *between* jobs, which is precisely what "finish current job before exit" requires. The stop command then waits (with timeout) for workers to report `stopped` or their pids to vanish, and honestly reports any still draining.

Worker liveness in `status` is judged by **heartbeat age**, not the state column — a SIGKILLed worker never got to say goodbye.

## 7. Execution semantics

- Commands run with `spawn(command, { shell: true })` — the assignment's jobs are shell commands (`sleep 2`, `echo hello`).
- Exit code 0 = success; anything else (including 127 command-not-found, signals, spawn failures) = failure feeding the retry machinery. The executor itself never throws.
- Timeouts (per-job `--timeout` or global `job-timeout-seconds`) SIGKILL the process and record status `timeout`.
- stdout/stderr are captured (truncated to 64 KiB/stream) and stored per attempt — `queuectl logs <id>` is the debugging story.

## 8. Configuration

A single typed registry (`CONFIG_KEYS`) declares every key: description, default, and Zod validation. The CLI, the workers, and `config list` all read through it, so:

- no value is hardcoded at a call site,
- invalid values are rejected at `set` time with a specific message,
- unknown keys get an error listing the valid ones,
- workers re-resolve config every poll, so changes apply to a **running** system.

## 9. What I would do differently at scale

| Concern | Current answer | At 100× scale |
|---|---|---|
| Throughput | SQLite serialized writers | Postgres + `SELECT … FOR UPDATE SKIP LOCKED` |
| Latency | 500 ms polling | LISTEN/NOTIFY or a broker |
| Worker supervision | detached processes + leases | systemd/k8s with liveness probes |
| Observability | `status` + NDJSON logs | metrics endpoint, tracing |

The module boundaries were drawn so that this migration is contained: the `JobStore` interface would keep its shape over a Postgres backend, and nothing outside `src/storage` knows SQL exists.
