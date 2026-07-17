import { Command } from 'commander';
import type { AppContext } from '../context.js';
import { jobToJson, success, table, truncate, formatTime } from '../output.js';

export function dlqCommand(getContext: () => AppContext): Command {
  const dlq = new Command('dlq').description('Inspect and retry permanently failed jobs');

  dlq
    .command('list')
    .description('List jobs in the Dead Letter Queue')
    .option('--json', 'machine-readable output')
    .action((options) => {
      const ctx = getContext();
      const jobs = ctx.jobs.listJobs({ state: 'dead', limit: 200 });
      if (options.json) {
        console.log(JSON.stringify(jobs.map(jobToJson), null, 2));
        return;
      }
      if (jobs.length === 0) {
        console.log('Dead Letter Queue is empty. 🎉');
        return;
      }
      console.log(
        table(
          ['ID', 'ATTEMPTS', 'COMMAND', 'FAILURE REASON', 'DIED AT'],
          jobs.map((job) => [
            job.id,
            String(job.attempts),
            truncate(job.command, 30),
            truncate(job.failureReason ?? job.lastError ?? 'unknown', 50),
            formatTime(job.finishedAt),
          ]),
        ),
      );
      console.log(`\n  Retry with: queuectl dlq retry <job-id>`);
    });

  dlq
    .command('retry')
    .description('Move a dead job back to pending with a fresh retry budget')
    .argument('<job-id>', 'id of the dead job to retry')
    .action((jobId: string) => {
      const ctx = getContext();
      const job = ctx.jobs.retryDeadJob(jobId);
      success(`Job "${job.id}" moved from DLQ back to pending (attempts reset to 0).`);
    });

  return dlq;
}
