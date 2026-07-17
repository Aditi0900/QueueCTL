import { Command } from 'commander';
import pc from 'picocolors';
import type { AppContext } from '../context.js';
import { HEARTBEAT_MAX_AGE_MS } from '../context.js';
import { JOB_STATES } from '../../core/types.js';
import { colorState, formatAge, formatDuration, table } from '../output.js';

export function statusCommand(getContext: () => AppContext): Command {
  return new Command('status')
    .description('Summary of job states, active workers, and execution metrics')
    .option('--json', 'machine-readable output')
    .action((options) => {
      const ctx = getContext();
      const counts = ctx.jobs.countsByState();
      const workers = ctx.workers.listActive(HEARTBEAT_MAX_AGE_MS);
      const metrics = ctx.jobs.metrics();

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              jobs: counts,
              workers: workers.map((w) => ({
                id: w.id,
                pid: w.pid,
                state: w.state,
                current_job: w.currentJobId,
                jobs_processed: w.jobsProcessed,
              })),
              metrics: {
                total_executions: metrics.totalExecutions,
                succeeded: metrics.succeeded,
                failed: metrics.failed,
                success_rate: metrics.successRate,
                avg_duration_ms: metrics.avgDurationMs,
              },
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(pc.bold('\n  Jobs'));
      console.log(
        table(
          ['STATE', 'COUNT'],
          JOB_STATES.map((state) => [colorState(state), String(counts[state])]),
        ),
      );

      console.log(pc.bold('\n  Workers'));
      if (workers.length === 0) {
        console.log(pc.dim('  none active — start some with: queuectl worker start --count 3'));
      } else {
        console.log(
          table(
            ['WORKER', 'PID', 'STATE', 'CURRENT JOB', 'PROCESSED', 'HEARTBEAT'],
            workers.map((w) => [
              w.id,
              String(w.pid),
              w.state === 'draining' ? pc.yellow(w.state) : pc.green(w.state),
              w.currentJobId ?? pc.dim('idle'),
              String(w.jobsProcessed),
              formatAge(w.heartbeatAt),
            ]),
          ),
        );
      }

      console.log(pc.bold('\n  Metrics'));
      const rate =
        metrics.successRate === null ? '—' : `${(metrics.successRate * 100).toFixed(1)}%`;
      console.log(
        table(
          ['EXECUTIONS', 'SUCCEEDED', 'FAILED', 'SUCCESS RATE', 'AVG DURATION'],
          [
            [
              String(metrics.totalExecutions),
              String(metrics.succeeded),
              String(metrics.failed),
              rate,
              formatDuration(metrics.avgDurationMs),
            ],
          ],
        ),
      );
      console.log();
    });
}
