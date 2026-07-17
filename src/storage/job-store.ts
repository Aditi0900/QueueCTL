import type { Database } from 'better-sqlite3';
import type { Job, JobState, Execution, ExecutionStatus, FailureOutcome } from '../core/types.js';
import { DuplicateJobError, JobNotFoundError, UserFacingError } from '../core/errors.js';
import { backoffDelayMs } from '../retry/backoff.js';
import type { ResolvedConfig } from '../config/config-store.js';

export interface EnqueueInput {
  id: string;
  command: string;
  maxRetries: number;
  priority?: number;
  timeoutMs?: number | null;
  /** Epoch ms before which the job must not run (delayed jobs). */
  runAt?: number;
}

export interface ExecutionInput {
  workerId: string;
  attempt: number;
  status: ExecutionStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  startedAt: number;
  finishedAt: number;
}

interface JobRow {
  id: string;
  command: string;
  state: JobState;
  attempts: number;
  max_retries: number;
  priority: number;
  timeout_ms: number | null;
  run_at: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  locked_by: string | null;
  lease_expires_at: number | null;
  last_error: string | null;
  last_exit_code: number | null;
  failure_reason: string | null;
}

/**
 * All reads and writes for jobs and their execution history.
 *
 * Concurrency model: every state transition is a single SQL statement
 * (or an explicit transaction), so competing worker processes can never
 * claim the same job — SQLite serializes writers, and the claim UPDATE's
 * WHERE clause only matches jobs that are still claimable.
 */
export class JobStore {
  constructor(private readonly db: Database) {}

  enqueue(input: EnqueueInput, now = Date.now()): Job {
    try {
      this.db
        .prepare(
          `INSERT INTO jobs (id, command, state, attempts, max_retries, priority, timeout_ms,
                             run_at, created_at, updated_at)
           VALUES (@id, @command, 'pending', 0, @maxRetries, @priority, @timeoutMs, @runAt, @now, @now)`,
        )
        .run({
          id: input.id,
          command: input.command,
          maxRetries: input.maxRetries,
          priority: input.priority ?? 0,
          timeoutMs: input.timeoutMs ?? null,
          runAt: input.runAt ?? now,
          now,
        });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DuplicateJobError(input.id);
      throw error;
    }
    return this.getJob(input.id);
  }

  getJob(id: string): Job {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    if (!row) throw new JobNotFoundError(id);
    return toJob(row);
  }

  listJobs(options: { state?: JobState; limit?: number } = {}): Job[] {
    const limit = options.limit ?? 100;
    const rows = options.state
      ? this.db
          .prepare('SELECT * FROM jobs WHERE state = ? ORDER BY updated_at DESC LIMIT ?')
          .all(options.state, limit)
      : this.db.prepare('SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?').all(limit);
    return (rows as JobRow[]).map(toJob);
  }

  countsByState(): Record<JobState, number> {
    const rows = this.db
      .prepare('SELECT state, COUNT(*) AS count FROM jobs GROUP BY state')
      .all() as Array<{ state: JobState; count: number }>;
    const counts: Record<JobState, number> = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
      dead: 0,
    };
    for (const row of rows) counts[row.state] = row.count;
    return counts;
  }

  /**
   * Atomically claim the next due job for a worker.
   *
   * The nested SELECT and the UPDATE run as one statement, so two
   * workers polling at the same instant can never both match the same
   * row: whichever UPDATE runs second no longer finds the job in a
   * claimable state. Jobs in `failed` state become due again once their
   * backoff delay (stored in run_at) has elapsed.
   */
  claimNextJob(workerId: string, leaseMs: number, now = Date.now()): Job | null {
    const row = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'processing',
             locked_by = @workerId,
             lease_expires_at = @leaseExpiresAt,
             started_at = @now,
             updated_at = @now
         WHERE id = (
           SELECT id FROM jobs
           WHERE state IN ('pending', 'failed') AND run_at <= @now
           ORDER BY priority DESC, run_at ASC, created_at ASC
           LIMIT 1
         )
         RETURNING *`,
      )
      .get({ workerId, leaseExpiresAt: now + leaseMs, now }) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  /**
   * Return jobs whose lease expired (worker crashed or was SIGKILLed
   * mid-job) to the pending state so another worker can pick them up.
   * The interrupted attempt is not counted against the job.
   */
  recoverExpiredLeases(now = Date.now()): Job[] {
    const rows = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'pending', locked_by = NULL, lease_expires_at = NULL,
             last_error = 'lease expired: recovered from interrupted worker',
             updated_at = @now
         WHERE state = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < @now
         RETURNING *`,
      )
      .all({ now }) as JobRow[];
    return rows.map(toJob);
  }

  completeJob(jobId: string, execution: ExecutionInput, now = Date.now()): Job {
    return this.db.transaction(() => {
      this.recordExecution(jobId, execution);
      this.db
        .prepare(
          `UPDATE jobs
           SET state = 'completed', attempts = attempts + 1, locked_by = NULL,
               lease_expires_at = NULL, finished_at = @now, updated_at = @now,
               last_exit_code = @exitCode, last_error = NULL, failure_reason = NULL
           WHERE id = @jobId`,
        )
        .run({ jobId, now, exitCode: execution.exitCode });
      return this.getJob(jobId);
    })();
  }

  /**
   * Record a failed execution and either schedule a retry with
   * exponential backoff or move the job to the DLQ. The decision and
   * both writes happen in one transaction so a crash can never leave a
   * job with inconsistent attempt/state data.
   */
  failJob(
    jobId: string,
    execution: ExecutionInput,
    errorMessage: string,
    config: ResolvedConfig,
    now = Date.now(),
  ): { job: Job; outcome: FailureOutcome } {
    return this.db.transaction((): { job: Job; outcome: FailureOutcome } => {
      const job = this.getJob(jobId);
      this.recordExecution(jobId, execution);

      const attempts = job.attempts + 1;
      const exhausted = attempts > job.maxRetries;

      if (exhausted) {
        this.db
          .prepare(
            `UPDATE jobs
             SET state = 'dead', attempts = @attempts, locked_by = NULL, lease_expires_at = NULL,
                 finished_at = @now, updated_at = @now, last_error = @errorMessage,
                 last_exit_code = @exitCode,
                 failure_reason = @failureReason
             WHERE id = @jobId`,
          )
          .run({
            jobId,
            attempts,
            now,
            errorMessage,
            exitCode: execution.exitCode,
            failureReason: `exhausted ${job.maxRetries} retries (${attempts} attempts); last error: ${errorMessage}`,
          });
        return { job: this.getJob(jobId), outcome: { nextState: 'dead', retryDelayMs: null } };
      }

      const retryDelayMs = backoffDelayMs(config.backoffBase, attempts, config.backoffCapSeconds);
      this.db
        .prepare(
          `UPDATE jobs
           SET state = 'failed', attempts = @attempts, locked_by = NULL, lease_expires_at = NULL,
               run_at = @runAt, updated_at = @now, last_error = @errorMessage,
               last_exit_code = @exitCode
           WHERE id = @jobId`,
        )
        .run({
          jobId,
          attempts,
          runAt: now + retryDelayMs,
          now,
          errorMessage,
          exitCode: execution.exitCode,
        });
      return { job: this.getJob(jobId), outcome: { nextState: 'failed', retryDelayMs } };
    })();
  }

  /** Requeue a DLQ job. Attempts reset so it gets a full retry budget. */
  retryDeadJob(jobId: string, now = Date.now()): Job {
    const job = this.getJob(jobId);
    if (job.state !== 'dead') {
      throw new UserFacingError(
        `Job "${jobId}" is in state "${job.state}", not in the DLQ. Only dead jobs can be retried with this command.`,
      );
    }
    this.db
      .prepare(
        `UPDATE jobs
         SET state = 'pending', attempts = 0, run_at = @now, updated_at = @now,
             started_at = NULL, finished_at = NULL, failure_reason = NULL
         WHERE id = @jobId`,
      )
      .run({ jobId, now });
    return this.getJob(jobId);
  }

  listExecutions(jobId: string): Execution[] {
    this.getJob(jobId); // throws JobNotFoundError for unknown IDs
    const rows = this.db
      .prepare('SELECT * FROM executions WHERE job_id = ? ORDER BY id ASC')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as number,
      jobId: row.job_id as string,
      workerId: row.worker_id as string,
      attempt: row.attempt as number,
      status: row.status as ExecutionStatus,
      exitCode: row.exit_code as number | null,
      stdout: row.stdout as string,
      stderr: row.stderr as string,
      durationMs: row.duration_ms as number,
      startedAt: row.started_at as number,
      finishedAt: row.finished_at as number,
    }));
  }

  /** Aggregate execution stats for `queuectl status`. */
  metrics(): {
    totalExecutions: number;
    succeeded: number;
    failed: number;
    successRate: number | null;
    avgDurationMs: number | null;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS succeeded,
                AVG(duration_ms) AS avg_duration
         FROM executions`,
      )
      .get() as { total: number; succeeded: number | null; avg_duration: number | null };
    const succeeded = row.succeeded ?? 0;
    return {
      totalExecutions: row.total,
      succeeded,
      failed: row.total - succeeded,
      successRate: row.total > 0 ? succeeded / row.total : null,
      avgDurationMs: row.avg_duration,
    };
  }

  private recordExecution(jobId: string, execution: ExecutionInput): void {
    this.db
      .prepare(
        `INSERT INTO executions (job_id, worker_id, attempt, status, exit_code, stdout, stderr,
                                 duration_ms, started_at, finished_at)
         VALUES (@jobId, @workerId, @attempt, @status, @exitCode, @stdout, @stderr,
                 @durationMs, @startedAt, @finishedAt)`,
      )
      .run({ jobId, ...execution });
  }
}

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    command: row.command,
    state: row.state,
    attempts: row.attempts,
    maxRetries: row.max_retries,
    priority: row.priority,
    timeoutMs: row.timeout_ms,
    runAt: row.run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lockedBy: row.locked_by,
    leaseExpiresAt: row.lease_expires_at,
    lastError: row.last_error,
    lastExitCode: row.last_exit_code,
    failureReason: row.failure_reason,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
  );
}
