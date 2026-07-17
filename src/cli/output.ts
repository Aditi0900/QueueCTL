import pc from 'picocolors';
import type { Job, JobState } from '../core/types.js';

/** Presentation helpers: tables, colors, and timestamp formatting. */

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, col) =>
    Math.max(visibleLength(header), ...rows.map((row) => visibleLength(row[col] ?? ''))),
  );
  const line = (cells: string[]) =>
    '  ' + cells.map((cell, col) => padVisible(cell, widths[col] ?? 0)).join('   ');
  const divider = '  ' + widths.map((width) => '─'.repeat(width)).join('───');
  return [line(headers.map((header) => pc.bold(header))), divider, ...rows.map(line)].join('\n');
}

const STATE_COLORS: Record<JobState, (text: string) => string> = {
  pending: pc.yellow,
  processing: pc.cyan,
  completed: pc.green,
  failed: pc.magenta,
  dead: pc.red,
};

export function colorState(state: JobState): string {
  return STATE_COLORS[state](state);
}

export function formatTime(epochMs: number | null): string {
  return epochMs === null ? '—' : new Date(epochMs).toISOString();
}

export function formatAge(epochMs: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - epochMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function truncate(text: string, max: number): string {
  const flattened = text.replace(/\s+/g, ' ').trim();
  return flattened.length <= max ? flattened : `${flattened.slice(0, max - 1)}…`;
}

/** Serialize a job in the assignment's JSON shape (ISO timestamps). */
export function jobToJson(job: Job): Record<string, unknown> {
  return {
    id: job.id,
    command: job.command,
    state: job.state,
    attempts: job.attempts,
    max_retries: job.maxRetries,
    priority: job.priority,
    run_at: formatTime(job.runAt),
    created_at: formatTime(job.createdAt),
    updated_at: formatTime(job.updatedAt),
    ...(job.lastError !== null && { last_error: job.lastError }),
    ...(job.failureReason !== null && { failure_reason: job.failureReason }),
  };
}

export function success(message: string): void {
  console.log(`${pc.green('✔')} ${message}`);
}

export function warn(message: string): void {
  console.log(`${pc.yellow('⚠')} ${message}`);
}

export function fail(message: string): void {
  console.error(`${pc.red('✖')} ${message}`);
}

function visibleLength(text: string): number {
  return text.replace(/\u001b\[[0-9;]*m/g, '').length;
}

function padVisible(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - visibleLength(text)));
}
