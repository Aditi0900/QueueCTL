import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserFacingError } from '../src/core/errors.js';
import { createTestEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => {
  env.cleanup();
});

describe('ConfigStore', () => {
  it('returns documented defaults when nothing is set', () => {
    expect(env.config.get('max-retries')).toBe(3);
    expect(env.config.get('backoff-base')).toBe(2);
  });

  it('persists set values', () => {
    env.config.set('max-retries', '5');
    expect(env.config.get('max-retries')).toBe(5);
    expect(env.config.list().find((entry) => entry.key === 'max-retries')?.isDefault).toBe(false);
  });

  it('rejects unknown keys with a helpful message', () => {
    expect(() => env.config.set('max-retry', '5')).toThrow(/Unknown config key/);
    expect(() => env.config.get('nope')).toThrow(UserFacingError);
  });

  it('validates values', () => {
    expect(() => env.config.set('max-retries', 'lots')).toThrow(UserFacingError);
    expect(() => env.config.set('backoff-base', '-2')).toThrow(UserFacingError);
    expect(() => env.config.set('poll-interval-ms', '5')).toThrow(UserFacingError);
  });

  it('resolve() gives workers a consistent snapshot', () => {
    env.config.set('backoff-base', '3');
    const cfg = env.config.resolve();
    expect(cfg.backoffBase).toBe(3);
    expect(cfg.maxRetries).toBe(3);
    expect(cfg.pollIntervalMs).toBe(500);
  });
});
