import path from 'node:path';
import pino from 'pino';
import type { Paths } from '../core/paths.js';

/**
 * Structured NDJSON logs, one file per worker under ~/.queuectl/logs/.
 * Workers run detached from the terminal, so files (not stdout) are
 * the reliable place for their diagnostics.
 */
export function createWorkerLogger(paths: Paths, workerId: string): pino.Logger {
  return pino(
    { base: { worker: workerId }, timestamp: pino.stdTimeFunctions.isoTime },
    pino.destination({ dest: path.join(paths.logs, `${workerId}.log`), sync: true }),
  );
}
