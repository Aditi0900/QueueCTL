import { Command } from 'commander';
import crypto from 'node:crypto';
import type { AppContext } from '../context.js';
import { HEARTBEAT_MAX_AGE_MS } from '../context.js';
import { spawnWorkers, stopWorkers } from '../../worker/supervisor.js';
import { Worker } from '../../worker/worker.js';
import { createWorkerLogger } from '../../logging/logger.js';
import { UserFacingError } from '../../core/errors.js';
import { success, warn, table } from '../output.js';

export function workerCommand(getContext: () => AppContext): Command {
  const worker = new Command('worker').description('Start and stop background workers');

  worker
    .command('start')
    .description('Start one or more worker processes')
    .option('-c, --count <n>', 'number of workers to start', '1')
    .option('--foreground', 'run a single worker in this terminal (Ctrl+C to stop gracefully)')
    .addHelpText(
      'after',
      `
Examples:
  $ queuectl worker start --count 3
  $ queuectl worker start --foreground`,
    )
    .action(async (options) => {
      const ctx = getContext();
      const count = Number(options.count);
      if (!Number.isInteger(count) || count < 1 || count > 64) {
        throw new UserFacingError('--count must be an integer between 1 and 64');
      }

      if (options.foreground) {
        if (count !== 1) throw new UserFacingError('--foreground runs exactly one worker');
        await runWorker(ctx, `worker-${crypto.randomBytes(3).toString('hex')}`);
        return;
      }

      const spawned = spawnWorkers(count, ctx.paths);
      success(`Started ${spawned.length} worker${spawned.length > 1 ? 's' : ''}`);
      console.log(
        table(
          ['WORKER', 'PID', 'LOG'],
          spawned.map((w) => [w.id, String(w.pid), `${ctx.paths.logs}/${w.id}.log`]),
        ),
      );
    });

  worker
    .command('stop')
    .description('Stop all workers gracefully (each finishes its current job first)')
    .option('--timeout <seconds>', 'how long to wait for workers to drain', '30')
    .action(async (options) => {
      const ctx = getContext();
      const timeoutMs = Number(options.timeout) * 1000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new UserFacingError('--timeout must be a positive number of seconds');
      }

      const result = await stopWorkers(ctx.workers, {
        heartbeatMaxAgeMs: HEARTBEAT_MAX_AGE_MS,
        timeoutMs,
      });
      if (result.requested.length === 0) {
        warn('No active workers to stop.');
        return;
      }
      success(
        `Stopped ${result.stopped.length}/${result.requested.length} worker${result.requested.length > 1 ? 's' : ''} gracefully`,
      );
      if (result.stillRunning.length > 0) {
        warn(
          `Still draining (long-running jobs): ${result.stillRunning.join(', ')}. ` +
            'They will exit after their current job finishes.',
        );
      }
    });

  // Hidden: the actual worker process entrypoint used by `worker start`.
  worker
    .command('run', { hidden: true })
    .requiredOption('--id <worker-id>')
    .action(async (options) => {
      const ctx = getContext();
      await runWorker(ctx, options.id);
    });

  return worker;
}

async function runWorker(ctx: AppContext, id: string): Promise<void> {
  const logger = createWorkerLogger(ctx.paths, id);
  const instance = new Worker({
    id,
    jobs: ctx.jobs,
    registry: ctx.workers,
    config: ctx.config,
    logger,
  });
  process.on('SIGTERM', () => instance.requestStop('SIGTERM'));
  process.on('SIGINT', () => instance.requestStop('SIGINT'));
  await instance.run();
}
