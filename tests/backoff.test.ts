import { describe, expect, it } from 'vitest';
import { backoffDelayMs } from '../src/retry/backoff.js';

describe('backoffDelayMs', () => {
  it('follows delay = base ^ attempts (in seconds)', () => {
    expect(backoffDelayMs(2, 1, 3600)).toBe(2_000);
    expect(backoffDelayMs(2, 2, 3600)).toBe(4_000);
    expect(backoffDelayMs(2, 3, 3600)).toBe(8_000);
    expect(backoffDelayMs(3, 2, 3600)).toBe(9_000);
  });

  it('caps runaway delays', () => {
    expect(backoffDelayMs(10, 10, 3600)).toBe(3_600_000);
  });

  it('handles base 1 (constant delay)', () => {
    expect(backoffDelayMs(1, 5, 3600)).toBe(1_000);
  });
});
