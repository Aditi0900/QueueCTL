import { Command } from 'commander';
import type { AppContext } from '../context.js';
import { JOB_STATES, type JobState } from '../../core/types.js';
import { UserFacingError } from '../../core/errors.js';
import { colorState, formatTime, jobToJson, table, truncate } from '../output.js';

export function listCommand(getContext: () => AppContext): Command {
  return new Command('list')
    .description('List jobs, optionally filtered by state')
    .option('-s, --state <state>', `one of: ${JOB_STATES.join(', ')}`)
    .option('-n, --limit <n>', 'maximum rows to show', '50')
    .option('--json', 'machine-readable output')
    .addHelpText(
      'after',
      `
Examples:
  $ queuectl list
  $ queuectl list --state pending
  $ queuectl list --state completed --json`,
    )
    .action((options) => {
      const ctx = getContext();

      let state: JobState | undefined;
      if (options.state !== undefined) {
        if (!JOB_STATES.includes(options.state)) {
          throw new UserFacingError(
            `Invalid state "${options.state}". Valid states: ${JOB_STATES.join(', ')}`,
          );
        }
        state = options.state as JobState;
      }
      const limit = Number(options.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new UserFacingError('--limit must be a positive integer');
      }

      const jobs = ctx.jobs.listJobs({ state, limit });
      if (options.json) {
        console.log(JSON.stringify(jobs.map(jobToJson), null, 2));
        return;
      }
      if (jobs.length === 0) {
        console.log(state ? `No jobs in state "${state}".` : 'No jobs yet.');
        return;
      }
      console.log(
        table(
          ['ID', 'STATE', 'ATTEMPTS', 'PRIORITY', 'COMMAND', 'UPDATED'],
          jobs.map((job) => [
            job.id,
            colorState(job.state),
            `${job.attempts}/${job.maxRetries + 1}`,
            String(job.priority),
            truncate(job.command, 40),
            formatTime(job.updatedAt),
          ]),
        ),
      );
    });
}
