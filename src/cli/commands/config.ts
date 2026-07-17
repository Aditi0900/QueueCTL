import { Command } from 'commander';
import pc from 'picocolors';
import type { AppContext } from '../context.js';
import { success, table } from '../output.js';

export function configCommand(getContext: () => AppContext): Command {
  const config = new Command('config').description(
    'View and change queue configuration (applies to running workers without restart)',
  );

  config
    .command('set')
    .description('Set a configuration value')
    .argument('<key>', 'e.g. max-retries, backoff-base, poll-interval-ms')
    .argument('<value>')
    .addHelpText(
      'after',
      `
Examples:
  $ queuectl config set max-retries 3
  $ queuectl config set backoff-base 2
  $ queuectl config set job-timeout-seconds 60`,
    )
    .action((key: string, value: string) => {
      const ctx = getContext();
      const parsed = ctx.config.set(key, value);
      success(`Set ${key} = ${parsed}`);
    });

  config
    .command('get')
    .description('Get a configuration value')
    .argument('<key>')
    .action((key: string) => {
      const ctx = getContext();
      console.log(ctx.config.get(key));
    });

  config
    .command('list')
    .description('Show all configuration keys and their effective values')
    .action(() => {
      const ctx = getContext();
      console.log(
        table(
          ['KEY', 'VALUE', 'SOURCE', 'DESCRIPTION'],
          ctx.config
            .list()
            .map((entry) => [
              entry.key,
              String(entry.value),
              entry.isDefault ? pc.dim('default') : pc.green('set'),
              entry.description,
            ]),
        ),
      );
    });

  return config;
}
