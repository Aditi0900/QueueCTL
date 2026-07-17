/**
 * Core domain types shared across the queue, workers, and CLI.
 * All timestamps are stored as Unix epoch milliseconds and formatted
 * as ISO-8601 strings only at the presentation layer.
 */

export const JOB_STATES = ['pending', 'processing', 'completed', 'failed', 'dead'] as const;

export type JobState = (typeof JOB_STATES)[number];

export interface Job {
  id: string;
  command: string;
  state: JobState;
  attempts: number;
  maxRetries: number;
  priority: number;
  /** Per-job timeout in ms. `null` means "use the configured default". */
  timeoutMs: number | null;
  /** Earliest time (epoch ms) a worker may pick this job up. */
  runAt: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Worker currently holding the lease, if any. */
  lockedBy: string | null;
  /** Lease expiry (epoch ms). Expired leases are recovered automatically. */
  leaseExpiresAt: number | null;
  lastError: string | null;
  lastExitCode: number | null;
  /** Human-readable reason a job landed in the DLQ. */
  failureReason: string | null;
}

export type ExecutionStatus = 'success' | 'failed' | 'timeout';

export interface Execution {
  id: number;
  jobId: string;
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

export type WorkerState = 'running' | 'draining' | 'stopped';

export interface WorkerInfo {
  id: string;
  pid: number;
  state: WorkerState;
  currentJobId: string | null;
  jobsProcessed: number;
  startedAt: number;
  heartbeatAt: number;
  stoppedAt: number | null;
}

/** Outcome of handling a failed execution. */
export interface FailureOutcome {
  nextState: 'failed' | 'dead';
  /** Delay before the next attempt, in ms. Only set when retrying. */
  retryDelayMs: number | null;
}
