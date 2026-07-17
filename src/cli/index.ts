import { Command } from 'commander';
import pc from 'picocolors';
import { createContext, type AppContext } from './context.js';
import { enqueueCommand } from './commands/enqueue.js';
import { workerCommand } from './commands/worker.js';
import { statusCommand } from './commands/status.js';
import { listCommand } from './commands/list.js';
import { dlqCommand } from './commands/dlq.js';
import { configCommand } from './commands/config.js';
import { logsCommand } from './commands/logs.js';
import { UserFacingError } from '../core/errors.js';
import { fail } from './output.js';

/**
 * CLI entrypoint. The context (database connection etc.) is created
 * lazily so `queuectl --help` never touches the filesystem.
 */
let context: AppContext | null = null;
const getContext = (): AppContext => (context ??= createContext());

const program = new Command('queuectl')
  .description(
    'A CLI background job queue with workers, retries with exponential backoff, and a DLQ',
  )
  .version('1.0.0')
  .addHelpText(
    'after',
    `
Quick start:
  $ queuectl enqueue '{"id":"job1","command":"echo hello"}'
  $ queuectl worker start --count 3
  $ queuectl status
  $ queuectl worker stop

State lives in ${pc.dim('~/.queuectl')} (override with QUEUECTL_HOME).`,
  );

program.addCommand(enqueueCommand(getContext));
program.addCommand(workerCommand(getContext));
program.addCommand(statusCommand(getContext));
program.addCommand(listCommand(getContext));
program.addCommand(dlqCommand(getContext));
program.addCommand(configCommand(getContext));
program.addCommand(logsCommand(getContext));

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof UserFacingError) {
      fail(error.message);
      process.exitCode = error.exitCode;
    } else {
      fail(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } finally {
    context?.db.close();
  }
}

void main();
