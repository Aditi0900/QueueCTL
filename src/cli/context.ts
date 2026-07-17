import type { Database } from 'better-sqlite3';
import { openDatabase } from '../storage/db.js';
import { JobStore } from '../storage/job-store.js';
import { WorkerRegistry } from '../storage/worker-registry.js';
import { ConfigStore } from '../config/config-store.js';
import { resolvePaths, ensureDirectories, type Paths } from '../core/paths.js';

/**
 * Composition root: every command receives its dependencies through
 * this context instead of constructing them, which keeps business
 * logic out of the CLI layer and makes each piece testable in
 * isolation.
 */
export interface AppContext {
  paths: Paths;
  db: Database;
  jobs: JobStore;
  workers: WorkerRegistry;
  config: ConfigStore;
}

export function createContext(): AppContext {
  const paths = resolvePaths();
  ensureDirectories(paths);
  const db = openDatabase(paths.database);
  return {
    paths,
    db,
    jobs: new JobStore(db),
    workers: new WorkerRegistry(db),
    config: new ConfigStore(db),
  };
}

/** A worker is shown as active if it heartbeat within this window. */
export const HEARTBEAT_MAX_AGE_MS = 15_000;
