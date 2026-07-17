/**
 * Errors that represent expected, user-facing failures (bad input,
 * duplicate IDs, missing jobs). The CLI catches these and prints a
 * clean message instead of a stack trace.
 */
export class UserFacingError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'UserFacingError';
    this.exitCode = exitCode;
  }
}

export class DuplicateJobError extends UserFacingError {
  constructor(id: string) {
    super(`A job with id "${id}" already exists. Job IDs must be unique.`);
    this.name = 'DuplicateJobError';
  }
}

export class JobNotFoundError extends UserFacingError {
  constructor(id: string) {
    super(`No job found with id "${id}".`);
    this.name = 'JobNotFoundError';
  }
}
