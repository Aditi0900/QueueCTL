import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { openDatabase } from '../src/storage/db.js';
import { JobStore } from '../src/storage/job-store.js';
import { ConfigStore, type ResolvedConfig } from '../src/config/config-store.js';
import { WorkerRegistry } from '../src/storage/worker-registry.js';

export interface TestEnv {
  dir: string;
  dbPath: string;
  db: Database;
  jobs: JobStore;
  config: ConfigStore;
  registry: WorkerRegistry;
  cleanup: () => void;
}

/** Fresh, isolated on-disk database per test (persistence is part of what we test). */
export function createTestEnv(): TestEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queuectl-test-'));
  const dbPath = path.join(dir, 'queuectl.db');
  const db = openDatabase(dbPath);
  return {
    dir,
    dbPath,
    db,
    jobs: new JobStore(db),
    config: new ConfigStore(db),
    registry: new WorkerRegistry(db),
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const testConfig: ResolvedConfig = {
  maxRetries: 3,
  backoffBase: 2,
  backoffCapSeconds: 3600,
  pollIntervalMs: 50,
  jobTimeoutSeconds: 0,
  leaseSeconds: 300,
};
