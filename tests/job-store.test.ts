import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/db.js';
import { JobStore } from '../src/storage/job-store.js';
import { DuplicateJobError, JobNotFoundError, UserFacingError } from '../src/core/errors.js';
import { createTestEnv, testConfig, type TestEnv } from './helpers.js';
import type { ExecutionInput } from '../src/storage/job-store.js';

let env: TestEnv;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => {
  env.cleanup();
});

const failedExecution = (attempt: number): ExecutionInput => ({
  workerId: 'w1',
  attempt,
  status: 'failed',
  exitCode: 1,
  stdout: '',
  stderr: 'boom',
  durationMs: 5,
  startedAt: Date.now(),
  finishedAt: Date.now(),
});

describe('enqueue', () => {
  it('creates a pending job with the assignment fields', () => {
    const job = env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    expect(job).toMatchObject({
      id: 'job1',
      command: 'echo hi',
      state: 'pending',
      attempts: 0,
      maxRetries: 3,
    });
    expect(job.createdAt).toBeGreaterThan(0);
  });

  it('rejects duplicate job ids', () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    expect(() => env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 })).toThrow(
      DuplicateJobError,
    );
  });
});

describe('claimNextJob', () => {
  it('claims a due pending job and locks it', () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    const claimed = env.jobs.claimNextJob('w1', 300_000);
    expect(claimed?.id).toBe('job1');
    expect(claimed?.state).toBe('processing');
    expect(claimed?.lockedBy).toBe('w1');
    // The same job can't be claimed twice.
    expect(env.jobs.claimNextJob('w2', 300_000)).toBeNull();
  });

  it('never hands the same job to concurrent claimers', () => {
    for (let i = 0; i < 20; i += 1) {
      env.jobs.enqueue({ id: `job${i}`, command: 'true', maxRetries: 0 });
    }
    const seen = new Set<string>();
    const workers = ['w1', 'w2', 'w3', 'w4', 'w5'];
    let claimed = 0;
    for (;;) {
      const worker = workers[claimed % workers.length]!;
      const job = env.jobs.claimNextJob(worker, 300_000);
      if (!job) break;
      expect(seen.has(job.id)).toBe(false);
      seen.add(job.id);
      claimed += 1;
    }
    expect(seen.size).toBe(20);
  });

  it('respects run_at for delayed jobs', () => {
    const future = Date.now() + 60_000;
    env.jobs.enqueue({ id: 'later', command: 'echo hi', maxRetries: 3, runAt: future });
    expect(env.jobs.claimNextJob('w1', 300_000)).toBeNull();
    expect(env.jobs.claimNextJob('w1', 300_000, future + 1)?.id).toBe('later');
  });

  it('prefers higher priority, then older jobs', () => {
    env.jobs.enqueue({ id: 'low', command: 'true', maxRetries: 0, priority: 0 }, 1000);
    env.jobs.enqueue({ id: 'high', command: 'true', maxRetries: 0, priority: 10 }, 2000);
    env.jobs.enqueue({ id: 'low-old', command: 'true', maxRetries: 0, priority: 0 }, 500);
    expect(env.jobs.claimNextJob('w1', 300_000)?.id).toBe('high');
    expect(env.jobs.claimNextJob('w1', 300_000)?.id).toBe('low-old');
    expect(env.jobs.claimNextJob('w1', 300_000)?.id).toBe('low');
  });
});

describe('failure and retry lifecycle', () => {
  it('schedules a retry with exponential backoff', () => {
    env.jobs.enqueue({ id: 'job1', command: 'false', maxRetries: 3 });
    env.jobs.claimNextJob('w1', 300_000);

    const now = Date.now();
    const { job, outcome } = env.jobs.failJob(
      'job1',
      failedExecution(1),
      'exit 1',
      testConfig,
      now,
    );
    expect(job.state).toBe('failed');
    expect(job.attempts).toBe(1);
    expect(outcome).toEqual({ nextState: 'failed', retryDelayMs: 2_000 }); // 2^1 seconds
    expect(job.runAt).toBe(now + 2_000);

    // Not claimable until the backoff elapses.
    expect(env.jobs.claimNextJob('w1', 300_000, now)).toBeNull();
    expect(env.jobs.claimNextJob('w1', 300_000, now + 2_001)?.id).toBe('job1');
  });

  it('moves a job to the DLQ after exhausting max_retries', () => {
    env.jobs.enqueue({ id: 'job1', command: 'false', maxRetries: 2 });
    let last: ReturnType<typeof env.jobs.failJob> | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claimed = env.jobs.claimNextJob('w1', 300_000, Date.now() + attempt * 100_000);
      expect(claimed?.id).toBe('job1');
      last = env.jobs.failJob('job1', failedExecution(attempt), 'exit 1', testConfig);
    }
    expect(last?.outcome.nextState).toBe('dead');
    expect(last?.job.state).toBe('dead');
    expect(last?.job.attempts).toBe(3); // 1 initial + 2 retries
    expect(last?.job.failureReason).toContain('exhausted 2 retries');
  });

  it('completes a job and records the execution', () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    env.jobs.claimNextJob('w1', 300_000);
    const job = env.jobs.completeJob('job1', {
      ...failedExecution(1),
      status: 'success',
      exitCode: 0,
      stdout: 'hi\n',
      stderr: '',
    });
    expect(job.state).toBe('completed');
    expect(job.lockedBy).toBeNull();
    expect(env.jobs.listExecutions('job1')).toHaveLength(1);
  });
});

describe('DLQ retry', () => {
  it('resets a dead job to pending with a fresh budget', () => {
    env.jobs.enqueue({ id: 'job1', command: 'false', maxRetries: 0 });
    env.jobs.claimNextJob('w1', 300_000);
    env.jobs.failJob('job1', failedExecution(1), 'exit 1', testConfig);
    expect(env.jobs.getJob('job1').state).toBe('dead');

    const retried = env.jobs.retryDeadJob('job1');
    expect(retried.state).toBe('pending');
    expect(retried.attempts).toBe(0);
    expect(retried.failureReason).toBeNull();
    // Execution history is preserved for auditing.
    expect(env.jobs.listExecutions('job1')).toHaveLength(1);
  });

  it('refuses to retry a job that is not dead', () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    expect(() => env.jobs.retryDeadJob('job1')).toThrow(UserFacingError);
  });

  it('reports missing jobs clearly', () => {
    expect(() => env.jobs.retryDeadJob('ghost')).toThrow(JobNotFoundError);
  });
});

describe('lease recovery (crashed workers)', () => {
  it('returns expired-lease jobs to pending without burning an attempt', () => {
    env.jobs.enqueue({ id: 'job1', command: 'sleep 100', maxRetries: 3 });
    const claimed = env.jobs.claimNextJob('w1', 1_000); // 1s lease
    expect(claimed?.state).toBe('processing');

    const afterExpiry = Date.now() + 2_000;
    const recovered = env.jobs.recoverExpiredLeases(afterExpiry);
    expect(recovered.map((job) => job.id)).toEqual(['job1']);

    const job = env.jobs.getJob('job1');
    expect(job.state).toBe('pending');
    expect(job.attempts).toBe(0);
    expect(job.lockedBy).toBeNull();
  });

  it('leaves live leases alone', () => {
    env.jobs.enqueue({ id: 'job1', command: 'sleep 100', maxRetries: 3 });
    env.jobs.claimNextJob('w1', 300_000);
    expect(env.jobs.recoverExpiredLeases()).toHaveLength(0);
  });
});

describe('persistence across restarts', () => {
  it('jobs and executions survive closing and reopening the database', () => {
    env.jobs.enqueue({ id: 'job1', command: 'echo hi', maxRetries: 3 });
    env.jobs.enqueue({ id: 'job2', command: 'false', maxRetries: 0 });
    env.jobs.claimNextJob('w1', 300_000);
    env.jobs.failJob('job2', failedExecution(1), 'exit 1', testConfig);
    env.db.close();

    // Simulate a restart: new connection to the same file.
    const reopened = openDatabase(env.dbPath);
    const jobs = new JobStore(reopened);
    expect(jobs.getJob('job1').state).toBe('processing');
    expect(jobs.getJob('job2').state).toBe('dead');
    expect(jobs.listExecutions('job2')).toHaveLength(1);
    reopened.close();

    env.db = openDatabase(env.dbPath); // so cleanup can close something
  });
});
