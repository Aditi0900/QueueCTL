import type { Database } from 'better-sqlite3';
import type { WorkerInfo, WorkerState } from '../core/types.js';

/**
 * Tracks worker processes in the shared database.
 *
 * Liveness is judged by heartbeat age rather than trusting the `state`
 * column alone: a worker that was SIGKILLed never got to mark itself
 * stopped, so `queuectl status` treats a stale heartbeat as dead.
 */
export class WorkerRegistry {
  constructor(private readonly db: Database) {}

  register(id: string, pid: number, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO workers (id, pid, state, started_at, heartbeat_at)
         VALUES (@id, @pid, 'running', @now, @now)
         ON CONFLICT(id) DO UPDATE SET
           pid = excluded.pid, state = 'running', started_at = excluded.started_at,
           heartbeat_at = excluded.heartbeat_at, stopped_at = NULL, current_job_id = NULL`,
      )
      .run({ id, pid, now });
  }

  heartbeat(id: string, currentJobId: string | null, now = Date.now()): void {
    this.db
      .prepare('UPDATE workers SET heartbeat_at = ?, current_job_id = ? WHERE id = ?')
      .run(now, currentJobId, id);
  }

  incrementProcessed(id: string): void {
    this.db.prepare('UPDATE workers SET jobs_processed = jobs_processed + 1 WHERE id = ?').run(id);
  }

  /** Ask every running worker to finish its current job and exit. */
  requestStopAll(): WorkerInfo[] {
    const rows = this.db
      .prepare(`UPDATE workers SET state = 'draining' WHERE state = 'running' RETURNING *`)
      .all() as WorkerRow[];
    return rows.map(toWorkerInfo);
  }

  /** Whether a stop was requested for this worker (checked each poll). */
  isDraining(id: string): boolean {
    const row = this.db.prepare('SELECT state FROM workers WHERE id = ?').get(id) as
      { state: WorkerState } | undefined;
    return row?.state === 'draining';
  }

  markStopped(id: string, now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE workers SET state = 'stopped', stopped_at = ?, current_job_id = NULL WHERE id = ?`,
      )
      .run(now, id);
  }

  /** Workers considered alive: not stopped and heartbeat within maxAgeMs. */
  listActive(maxAgeMs: number, now = Date.now()): WorkerInfo[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workers
         WHERE state != 'stopped' AND heartbeat_at >= ?
         ORDER BY started_at ASC`,
      )
      .all(now - maxAgeMs) as WorkerRow[];
    return rows.map(toWorkerInfo);
  }

  listAll(): WorkerInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM workers ORDER BY started_at ASC')
      .all() as WorkerRow[];
    return rows.map(toWorkerInfo);
  }
}

interface WorkerRow {
  id: string;
  pid: number;
  state: WorkerState;
  current_job_id: string | null;
  jobs_processed: number;
  started_at: number;
  heartbeat_at: number;
  stopped_at: number | null;
}

function toWorkerInfo(row: WorkerRow): WorkerInfo {
  return {
    id: row.id,
    pid: row.pid,
    state: row.state,
    currentJobId: row.current_job_id,
    jobsProcessed: row.jobs_processed,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    stoppedAt: row.stopped_at,
  };
}
