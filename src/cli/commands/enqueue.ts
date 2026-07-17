import { Command } from 'commander';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { UserFacingError } from '../../core/errors.js';
import { jobToJson, success } from '../output.js';

/**
 * Accepts the assignment's JSON payload plus optional scheduling fields.
 * Flags override JSON fields, and sensible defaults come from config —
 * `queuectl enqueue '{"command":"echo hi"}'` is enough to get going.
 */
const payloadSchema = z
  .object({
    id: z.string().min(1).max(200).optional(),
    command: z.string().min(1, 'command must be a non-empty string'),
    max_retries: z.number().int().nonnegative().max(50).optional(),
    priority: z.number().int().min(-100).max(100).optional(),
    timeout_seconds: z.number().int().positive().optional(),
    delay_seconds: z.number().int().nonnegative().optional(),
    run_at: z.string().optional(),
  })
  .strict();

export function enqueueCommand(getContext: () => AppContext): Command {
  return new Command('enqueue')
    .description('Add a job to the queue')
    .argument('<job-json>', `job payload, e.g. '{"id":"job1","command":"echo hello"}'`)
    .option('-p, --priority <n>', 'higher runs first (default 0)', parseIntStrict)
    .option('--max-retries <n>', 'override configured max-retries for this job', parseIntStrict)
    .option('--timeout <seconds>', 'kill the command after this many seconds', parseIntStrict)
    .option('--delay <seconds>', 'delay first execution (scheduled job)', parseIntStrict)
    .option('--run-at <iso8601>', 'run at a specific time, e.g. 2025-11-04T10:30:00Z')
    .option('--json', 'print the created job as JSON')
    .addHelpText(
      'after',
      `
Examples:
  $ queuectl enqueue '{"id":"job1","command":"sleep 2"}'
  $ queuectl enqueue '{"command":"echo hello"}' --priority 5
  $ queuectl enqueue '{"id":"nightly","command":"./backup.sh"}' --delay 60
  $ queuectl enqueue '{"id":"fragile","command":"flaky-tool"}' --max-retries 5`,
    )
    .action((jobJson: string, options) => {
      const ctx = getContext();

      let raw: unknown;
      try {
        raw = JSON.parse(jobJson);
      } catch {
        throw new UserFacingError(
          `Invalid JSON payload. Expected something like '{"id":"job1","command":"sleep 2"}'.`,
        );
      }
      const parsed = payloadSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new UserFacingError(
          `Invalid job payload${issue ? `: ${issue.path.join('.') || 'payload'} — ${issue.message}` : ''}`,
        );
      }
      const payload = parsed.data;

      const runAtIso = options.runAt ?? payload.run_at;
      let runAt: number | undefined;
      if (runAtIso !== undefined) {
        const time = Date.parse(runAtIso);
        if (Number.isNaN(time)) {
          throw new UserFacingError(`Invalid --run-at value "${runAtIso}". Use ISO-8601.`);
        }
        runAt = time;
      }
      const delaySeconds = options.delay ?? payload.delay_seconds;
      if (delaySeconds !== undefined) runAt = Date.now() + delaySeconds * 1000;

      const timeoutSeconds = options.timeout ?? payload.timeout_seconds;
      const job = ctx.jobs.enqueue({
        id: payload.id ?? `job-${crypto.randomBytes(4).toString('hex')}`,
        command: payload.command,
        maxRetries: options.maxRetries ?? payload.max_retries ?? ctx.config.get('max-retries'),
        priority: options.priority ?? payload.priority,
        timeoutMs: timeoutSeconds !== undefined ? timeoutSeconds * 1000 : null,
        runAt,
      });

      if (options.json) {
        console.log(JSON.stringify(jobToJson(job), null, 2));
        return;
      }
      const when =
        job.runAt > Date.now() ? ` (scheduled for ${new Date(job.runAt).toISOString()})` : '';
      success(`Enqueued job "${job.id}"${when}`);
    });
}

function parseIntStrict(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new UserFacingError(`"${value}" is not an integer`);
  return parsed;
}
