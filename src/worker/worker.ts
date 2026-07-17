import type pino from 'pino';
import type { JobStore } from '../storage/job-store.js';
import type { WorkerRegistry } from '../storage/worker-registry.js';
import type { ConfigStore } from '../config/config-store.js';
import type { Job } from '../core/types.js';
import { executeCommand } from './executor.js';

export interface WorkerDeps {
  id: string;
  jobs: JobStore;
  registry: WorkerRegistry;
  config: ConfigStore;
  logger: pino.Logger;
}

/**
 * A single worker: poll → claim → execute → complete/fail/DLQ → repeat.
 *
 * Graceful shutdown: SIGTERM/SIGINT (from `queuectl worker stop` or the
 * terminal) and the database `draining` flag both set `stopping`. The
 * loop never abandons a running job — it finishes the current execution,
 * records the outcome, deregisters, and only then exits.
 */
export class Worker {
  private stopping = false;
  private currentJob: Job | null = null;

  constructor(private readonly deps: WorkerDeps) {}

  requestStop(reason: string): void {
    if (this.stopping) return;
    this.stopping = true;
    this.deps.logger.info({ reason }, 'stop requested; finishing current job');
  }

  async run(): Promise<void> {
    const { id, jobs, registry, config, logger } = this.deps;
    registry.register(id, process.pid);
    logger.info('worker started');

    while (!this.stopping) {
      // Config is re-read every iteration so `queuectl config set`
      // takes effect on live workers without a restart.
      const cfg = config.resolve();

      const recovered = jobs.recoverExpiredLeases();
      for (const job of recovered) {
        logger.warn({ job: job.id }, 'recovered job with expired lease');
      }

      const job = jobs.claimNextJob(id, cfg.leaseSeconds * 1000);
      if (!job) {
        registry.heartbeat(id, null);
        await sleep(cfg.pollIntervalMs);
        if (registry.isDraining(id)) this.requestStop('drain flag set via queuectl worker stop');
        continue;
      }

      this.currentJob = job;
      registry.heartbeat(id, job.id);
      logger.info({ job: job.id, attempt: job.attempts + 1, command: job.command }, 'job claimed');

      const timeoutMs =
        job.timeoutMs ?? (cfg.jobTimeoutSeconds > 0 ? cfg.jobTimeoutSeconds * 1000 : null);
      const result = await executeCommand(job.command, { timeoutMs });

      const execution = {
        workerId: id,
        attempt: job.attempts + 1,
        status: result.status,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
      };

      if (result.status === 'success') {
        jobs.completeJob(job.id, execution);
        logger.info({ job: job.id, durationMs: result.durationMs }, 'job completed');
      } else {
        const { outcome } = jobs.failJob(
          job.id,
          execution,
          result.errorMessage ?? 'unknown error',
          cfg,
        );
        if (outcome.nextState === 'dead') {
          logger.error({ job: job.id, error: result.errorMessage }, 'job moved to DLQ');
        } else {
          logger.warn(
            { job: job.id, error: result.errorMessage, retryInMs: outcome.retryDelayMs },
            'job failed; retry scheduled',
          );
        }
      }

      registry.incrementProcessed(id);
      this.currentJob = null;
      registry.heartbeat(id, null);
      if (registry.isDraining(id)) this.requestStop('drain flag set via queuectl worker stop');
    }

    registry.markStopped(id);
    logger.info('worker stopped gracefully');
  }

  get busyWith(): string | null {
    return this.currentJob?.id ?? null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
