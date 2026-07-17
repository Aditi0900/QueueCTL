import { Command } from 'commander';
import pc from 'picocolors';
import type { AppContext } from '../context.js';
import { formatDuration, formatTime } from '../output.js';

/**
 * Bonus: full execution history for a job — every attempt with its
 * exit code, duration, and captured stdout/stderr. Invaluable when
 * figuring out why a job ended up in the DLQ.
 */
export function logsCommand(getContext: () => AppContext): Command {
  return new Command('logs')
    .description('Show the execution history and captured output of a job')
    .argument('<job-id>')
    .option('--json', 'machine-readable output')
    .action((jobId: string, options) => {
      const ctx = getContext();
      const executions = ctx.jobs.listExecutions(jobId);

      if (options.json) {
        console.log(JSON.stringify(executions, null, 2));
        return;
      }
      if (executions.length === 0) {
        console.log(`Job "${jobId}" has not been executed yet.`);
        return;
      }
      for (const execution of executions) {
        const statusColor =
          execution.status === 'success'
            ? pc.green
            : execution.status === 'timeout'
              ? pc.yellow
              : pc.red;
        console.log(
          pc.bold(
            `\n  Attempt ${execution.attempt} — ${statusColor(execution.status)} ` +
              `(exit ${execution.exitCode ?? '—'}, ${formatDuration(execution.durationMs)}, ` +
              `worker ${execution.workerId}, ${formatTime(execution.startedAt)})`,
          ),
        );
        if (execution.stdout.trim()) {
          console.log(pc.dim('  stdout:'));
          console.log(indent(execution.stdout));
        }
        if (execution.stderr.trim()) {
          console.log(pc.dim('  stderr:'));
          console.log(indent(execution.stderr));
        }
      }
      console.log();
    });
}

function indent(text: string): string {
  return text
    .trimEnd()
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
}
