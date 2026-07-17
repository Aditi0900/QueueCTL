import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Paths } from '../core/paths.js';
import type { WorkerRegistry } from '../storage/worker-registry.js';
import type { WorkerInfo } from '../core/types.js';

/**
 * Spawns and stops worker processes.
 *
 * Each worker is a detached child running the hidden `worker run`
 * command, so workers keep processing after the launching terminal
 * closes. Stopping is belt-and-braces: a `draining` flag in the
 * database (survives PID reuse and unreachable processes) plus a
 * SIGTERM for immediate wake-up.
 */
export function spawnWorkers(count: number, paths: Paths): Array<{ id: string; pid: number }> {
  const spawned: Array<{ id: string; pid: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const id = `worker-${crypto.randomBytes(3).toString('hex')}`;
    const logFd = fs.openSync(path.join(paths.logs, `${id}.out`), 'a');
    const child = spawn(
      process.execPath,
      [...process.execArgv, entrypoint(), 'worker', 'run', '--id', id],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...process.env, QUEUECTL_HOME: paths.home },
      },
    );
    fs.closeSync(logFd);
    child.unref();
    spawned.push({ id, pid: child.pid ?? -1 });
  }
  return spawned;
}

/**
 * Request a graceful stop of all active workers and wait (up to
 * timeoutMs) for them to finish their current jobs and exit.
 */
export async function stopWorkers(
  registry: WorkerRegistry,
  options: { heartbeatMaxAgeMs: number; timeoutMs: number },
): Promise<{ requested: WorkerInfo[]; stopped: string[]; stillRunning: string[] }> {
  const active = registry.listActive(options.heartbeatMaxAgeMs);
  registry.requestStopAll();

  for (const worker of active) {
    try {
      process.kill(worker.pid, 'SIGTERM');
    } catch {
      // Process already gone; the drain flag covers anything unreachable.
    }
  }

  const deadline = Date.now() + options.timeoutMs;
  const remaining = new Set(active.map((worker) => worker.id));
  while (remaining.size > 0 && Date.now() < deadline) {
    await sleep(200);
    for (const worker of registry.listAll()) {
      if (remaining.has(worker.id) && (worker.state === 'stopped' || !isAlive(worker.pid))) {
        remaining.delete(worker.id);
      }
    }
  }

  return {
    requested: active,
    stopped: active.map((worker) => worker.id).filter((id) => !remaining.has(id)),
    stillRunning: [...remaining],
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The script to re-invoke: works for both dist/ builds and tsx dev runs. */
function entrypoint(): string {
  return process.argv[1] ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
