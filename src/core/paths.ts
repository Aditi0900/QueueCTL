import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/**
 * All queuectl state lives under a single home directory:
 *
 *   ~/.queuectl/
 *     queuectl.db      SQLite database (jobs, executions, workers, config)
 *     logs/            per-worker NDJSON log files
 *
 * Override with QUEUECTL_HOME (used by tests and the demo script to
 * run against an isolated, throwaway environment).
 */
export interface Paths {
  home: string;
  database: string;
  logs: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.QUEUECTL_HOME ?? path.join(os.homedir(), '.queuectl');
  return {
    home,
    database: path.join(home, 'queuectl.db'),
    logs: path.join(home, 'logs'),
  };
}

export function ensureDirectories(paths: Paths): void {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.mkdirSync(paths.logs, { recursive: true });
}
