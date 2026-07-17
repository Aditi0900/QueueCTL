import { describe, expect, it } from 'vitest';
import { executeCommand } from '../src/worker/executor.js';

describe('executeCommand', () => {
  it('captures stdout and exit code 0 on success', async () => {
    const result = await executeCommand('echo hello');
    expect(result.status).toBe('success');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello');
    expect(result.errorMessage).toBeNull();
  });

  it('reports non-zero exit codes as failures', async () => {
    const result = await executeCommand('exit 3');
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(3);
    expect(result.errorMessage).toContain('exited with code 3');
  });

  it('handles command-not-found gracefully (exit 127)', async () => {
    const result = await executeCommand('definitely-not-a-real-command-xyz');
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(127);
    expect(result.errorMessage).toContain('command not found');
  });

  it('captures stderr', async () => {
    const result = await executeCommand('echo oops 1>&2; exit 1');
    expect(result.stderr.trim()).toBe('oops');
  });

  it('kills jobs that exceed their timeout', async () => {
    const result = await executeCommand('sleep 5', { timeoutMs: 200 });
    expect(result.status).toBe('timeout');
    expect(result.errorMessage).toContain('timed out');
    expect(result.durationMs).toBeLessThan(2_000);
  });

  it('measures duration', async () => {
    const result = await executeCommand('sleep 0.2');
    expect(result.durationMs).toBeGreaterThanOrEqual(150);
  });
});
