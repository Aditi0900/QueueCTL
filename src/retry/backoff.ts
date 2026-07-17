/**
 * Exponential backoff, exactly as specified by the assignment:
 *
 *   delay = base ^ attempts   (seconds)
 *
 * `attempts` is the number of attempts already made, so the first retry
 * after one failure waits base^1 seconds, the second base^2, and so on.
 * The delay is capped to keep pathological base/attempt combinations
 * from scheduling a retry years into the future.
 */
export function backoffDelayMs(base: number, attempts: number, capSeconds: number): number {
  const raw = Math.pow(base, attempts);
  const capped = Math.min(raw, capSeconds);
  return Math.round(capped * 1000);
}
