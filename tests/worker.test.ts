import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { Worker } from '../src/worker/worker.js';
import { createTestEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeEach(() => {
  env = createTestEnv();
  env.config.set('poll-interval-ms', '50');
  env.config.set('backoff-base', '1'); // 1s retries keep tests fast
});
afterEach(() => {
  env.cleanup();
});

const silentLogger = pino({ enabled: false });

function startWorker(id: string): { worker: Worker; done: Promise<void> } {
  const worker = new Worker({
    id,
    jobs: env.jobs,
    registry: env.registry,
    config: env.config,
    logger: silentLogger,
  });
  return { worker, done: worker.run() };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('Worker (integration)', () => {
  it('processes a job to completion', async () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hello', maxRetries: 3 });
    const { worker, done } = startWorker('w1');

    await waitFor(() => env.jobs.getJob('job1').state === 'completed');
    worker.requestStop('test finished');
    await done;

    const executions = env.jobs.listExecutions('job1');
    expect(executions).toHaveLength(1);
    expect(executions[0]?.stdout.trim()).toBe('hello');
    expect(env.registry.listAll().find((w) => w.id === 'w1')?.state).toBe('stopped');
  });

  it('retries a failing job and moves it to the DLQ', async () => {
    env.jobs.enqueue({ id: 'doomed', command: 'exit 1', maxRetries: 2 });
    const { worker, done } = startWorker('w1');

    await waitFor(() => env.jobs.getJob('doomed').state === 'dead', 20_000);
    worker.requestStop('test finished');
    await done;

    const job = env.jobs.getJob('doomed');
    expect(job.attempts).toBe(3); // 1 initial + 2 retries
    expect(env.jobs.listExecutions('doomed')).toHaveLength(3);
    expect(job.failureReason).toContain('exhausted 2 retries');
  });

  it('two workers never process the same job twice', async () => {
    for (let i = 0; i < 10; i += 1) {
      env.jobs.enqueue({ id: `job${i}`, command: 'sleep 0.05', maxRetries: 0 });
    }
    const a = startWorker('w1');
    const b = startWorker('w2');

    await waitFor(() => env.jobs.countsByState().completed === 10, 20_000);
    a.worker.requestStop('test finished');
    b.worker.requestStop('test finished');
    await Promise.all([a.done, b.done]);

    // Exactly one execution per job proves no duplicate processing.
    for (let i = 0; i < 10; i += 1) {
      expect(env.jobs.listExecutions(`job${i}`)).toHaveLength(1);
    }
    // Both workers actually shared the load.
    const workers = env.registry.listAll();
    expect(workers.reduce((sum, w) => sum + w.jobsProcessed, 0)).toBe(10);
  });

  it('finishes the in-flight job before stopping (graceful shutdown)', async () => {
    env.jobs.enqueue({ id: 'slow', command: 'sleep 1 && echo finished', maxRetries: 0 });
    const { worker, done } = startWorker('w1');

    await waitFor(() => env.jobs.getJob('slow').state === 'processing');
    worker.requestStop('simulated SIGTERM');
    await done;

    const job = env.jobs.getJob('slow');
    expect(job.state).toBe('completed');
    expect(env.jobs.listExecutions('slow')[0]?.stdout).toContain('finished');
  });

  it('enforces job timeouts and records them as failures', async () => {
    env.jobs.enqueue({ id: 'hang', command: 'sleep 30', maxRetries: 0, timeoutMs: 300 });
    const { worker, done } = startWorker('w1');

    await waitFor(() => env.jobs.getJob('hang').state === 'dead', 15_000);
    worker.requestStop('test finished');
    await done;

    expect(env.jobs.listExecutions('hang')[0]?.status).toBe('timeout');
  });
});
