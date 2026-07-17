import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

/**
 * Opens (and migrates) the SQLite database.
 *
 * WAL mode + a generous busy timeout let multiple worker processes and
 * CLI invocations share the database safely: writers never corrupt each
 * other, and readers never block writers.
 */
export function openDatabase(databasePath: string): Database.Database {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });

  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  migrate(db);
  return db;
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id               TEXT PRIMARY KEY,
      command          TEXT NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('pending','processing','completed','failed','dead')),
      attempts         INTEGER NOT NULL DEFAULT 0,
      max_retries      INTEGER NOT NULL DEFAULT 3,
      priority         INTEGER NOT NULL DEFAULT 0,
      timeout_ms       INTEGER,
      run_at           INTEGER NOT NULL,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER,
      locked_by        TEXT,
      lease_expires_at INTEGER,
      last_error       TEXT,
      last_exit_code   INTEGER,
      failure_reason   TEXT
    );

    -- Covers the hot path: claiming the next due job by state + due time,
    -- ordered by priority.
    CREATE INDEX IF NOT EXISTS idx_jobs_claim
      ON jobs (state, run_at, priority DESC, created_at);

    CREATE TABLE IF NOT EXISTS executions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      worker_id   TEXT NOT NULL,
      attempt     INTEGER NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('success','failed','timeout')),
      exit_code   INTEGER,
      stdout      TEXT NOT NULL DEFAULT '',
      stderr      TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_executions_job ON executions (job_id, id);

    CREATE TABLE IF NOT EXISTS workers (
      id             TEXT PRIMARY KEY,
      pid            INTEGER NOT NULL,
      state          TEXT NOT NULL CHECK (state IN ('running','draining','stopped')),
      current_job_id TEXT,
      jobs_processed INTEGER NOT NULL DEFAULT 0,
      started_at     INTEGER NOT NULL,
      heartbeat_at   INTEGER NOT NULL,
      stopped_at     INTEGER
    );

    CREATE TABLE IF NOT EXISTS config (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}
