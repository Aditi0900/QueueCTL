import { spawn } from 'node:child_process';
import type { ExecutionStatus } from '../core/types.js';

/** Keep at most 64 KiB of each stream so a chatty job can't bloat the DB. */
const MAX_CAPTURED_BYTES = 64 * 1024;

export interface CommandResult {
  status: ExecutionStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  startedAt: number;
  finishedAt: number;
  /** Human-readable failure summary (exit code, signal, timeout, spawn error). */
  errorMessage: string | null;
}

/**
 * Run a job's shell command, capturing output and exit status.
 *
 * Success is exit code 0; anything else — non-zero exit, missing
 * command (shell exits 127), signal, spawn failure, or timeout — is a
 * failure that the retry machinery will handle. This function itself
 * never throws.
 */
export function executeCommand(
  command: string,
  options: { timeoutMs: number | null } = { timeoutMs: null },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs)
        : null;

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURED_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURED_BYTES) stderr += chunk.toString('utf8');
    });

    const finish = (result: Omit<CommandResult, 'startedAt' | 'finishedAt' | 'durationMs'>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const finishedAt = Date.now();
      resolve({ ...result, startedAt, finishedAt, durationMs: finishedAt - startedAt });
    };

    child.on('error', (error) => {
      finish({
        status: 'failed',
        exitCode: null,
        stdout,
        stderr,
        errorMessage: `failed to spawn command: ${error.message}`,
      });
    });

    child.on('close', (code, signal) => {
      const trimmedStdout = stdout.slice(0, MAX_CAPTURED_BYTES);
      const trimmedStderr = stderr.slice(0, MAX_CAPTURED_BYTES);
      if (timedOut) {
        finish({
          status: 'timeout',
          exitCode: code,
          stdout: trimmedStdout,
          stderr: trimmedStderr,
          errorMessage: `timed out after ${options.timeoutMs} ms and was killed`,
        });
      } else if (code === 0) {
        finish({
          status: 'success',
          exitCode: 0,
          stdout: trimmedStdout,
          stderr: trimmedStderr,
          errorMessage: null,
        });
      } else {
        finish({
          status: 'failed',
          exitCode: code,
          stdout: trimmedStdout,
          stderr: trimmedStderr,
          errorMessage:
            code !== null
              ? `exited with code ${code}${code === 127 ? ' (command not found)' : ''}`
              : `terminated by signal ${signal}`,
        });
      }
    });
  });
}
