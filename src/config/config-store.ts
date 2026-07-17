import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { UserFacingError } from '../core/errors.js';

/**
 * Configuration lives in the database so every process — CLI and
 * workers alike — sees the same values, and changes made with
 * `queuectl config set` take effect on running workers at their next
 * poll without a restart. Nothing is hardcoded at call sites; defaults
 * exist only here, in one declared registry.
 */

interface ConfigKeySpec {
  description: string;
  defaultValue: number;
  schema: z.ZodType<number>;
}

const positiveInt = z.coerce.number().int().positive();
const nonNegativeInt = z.coerce.number().int().nonnegative();

export const CONFIG_KEYS: Record<string, ConfigKeySpec> = {
  'max-retries': {
    description: 'Retries before a job moves to the DLQ (per-job override allowed)',
    defaultValue: 3,
    schema: nonNegativeInt.pipe(z.number().max(50)),
  },
  'backoff-base': {
    description: 'Base for exponential backoff: delay = base ^ attempts seconds',
    defaultValue: 2,
    schema: positiveInt.pipe(z.number().max(60)),
  },
  'backoff-cap-seconds': {
    description: 'Upper bound on a single retry delay',
    defaultValue: 3600,
    schema: positiveInt,
  },
  'poll-interval-ms': {
    description: 'How often an idle worker polls for due jobs',
    defaultValue: 500,
    schema: positiveInt.pipe(z.number().min(50).max(60_000)),
  },
  'job-timeout-seconds': {
    description: 'Default execution timeout; 0 disables timeouts',
    defaultValue: 0,
    schema: nonNegativeInt,
  },
  'lease-seconds': {
    description: 'Job lease duration; expired leases are recovered from crashed workers',
    defaultValue: 300,
    schema: positiveInt.pipe(z.number().min(10)),
  },
};

export type ConfigKey = keyof typeof CONFIG_KEYS;

export interface ResolvedConfig {
  maxRetries: number;
  backoffBase: number;
  backoffCapSeconds: number;
  pollIntervalMs: number;
  jobTimeoutSeconds: number;
  leaseSeconds: number;
}

export class ConfigStore {
  constructor(private readonly db: Database) {}

  get(key: string): number {
    const spec = this.spec(key);
    const row = this.db.prepare('SELECT value FROM config WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row ? spec.schema.parse(row.value) : spec.defaultValue;
  }

  set(key: string, rawValue: string): number {
    const spec = this.spec(key);
    const parsed = spec.schema.safeParse(rawValue);
    if (!parsed.success) {
      throw new UserFacingError(
        `Invalid value "${rawValue}" for ${key}: ${parsed.error.issues[0]?.message ?? 'not a valid number'}`,
      );
    }
    this.db
      .prepare(
        `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(parsed.data), Date.now());
    return parsed.data;
  }

  /** All keys with their effective values (set or default). */
  list(): Array<{ key: string; value: number; isDefault: boolean; description: string }> {
    const setKeys = new Set(
      (this.db.prepare('SELECT key FROM config').all() as Array<{ key: string }>).map(
        (row) => row.key,
      ),
    );
    return Object.entries(CONFIG_KEYS).map(([key, spec]) => ({
      key,
      value: this.get(key),
      isDefault: !setKeys.has(key),
      description: spec.description,
    }));
  }

  /** Snapshot used by workers; re-read each poll so changes apply live. */
  resolve(): ResolvedConfig {
    return {
      maxRetries: this.get('max-retries'),
      backoffBase: this.get('backoff-base'),
      backoffCapSeconds: this.get('backoff-cap-seconds'),
      pollIntervalMs: this.get('poll-interval-ms'),
      jobTimeoutSeconds: this.get('job-timeout-seconds'),
      leaseSeconds: this.get('lease-seconds'),
    };
  }

  private spec(key: string): ConfigKeySpec {
    const spec = CONFIG_KEYS[key];
    if (!spec) {
      throw new UserFacingError(
        `Unknown config key "${key}". Valid keys: ${Object.keys(CONFIG_KEYS).join(', ')}`,
      );
    }
    return spec;
  }
}
