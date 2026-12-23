export class ConsoleValidationError extends Error {
  constructor() {
    super('Invalid console command');
    this.name = 'ConsoleValidationError';
  }
}

export class ConsoleForbiddenError extends Error {
  constructor() {
    super('Console access forbidden');
    this.name = 'ConsoleForbiddenError';
  }
}

export class ConsoleNotFoundError extends Error {
  constructor() {
    super('Console target not found');
    this.name = 'ConsoleNotFoundError';
  }
}

export class ConsoleTargetUnavailableError extends Error {
  constructor() {
    super('Console target unavailable');
    this.name = 'ConsoleTargetUnavailableError';
  }
}

export class ConsoleBusyError extends Error {
  constructor() {
    super('Console target busy');
    this.name = 'ConsoleBusyError';
  }
}

export class ConsoleRateLimitError extends Error {
  constructor(readonly retryAfterSeconds?: number) {
    super('Console rate limit exceeded');
    this.name = 'ConsoleRateLimitError';
  }
}

export class ConsoleCapacityError extends ConsoleRateLimitError {
  constructor() {
    super();
    this.name = 'ConsoleCapacityError';
  }
}

export class ConsoleDockerUnavailableError extends Error {
  constructor() {
    super('Docker daemon unreachable');
    this.name = 'ConsoleDockerUnavailableError';
  }
}

export class ConsoleRconUnavailableError extends Error {
  constructor() {
    super('RCON unavailable');
    this.name = 'ConsoleRconUnavailableError';
  }
}

export class ConsoleTimeoutError extends Error {
  constructor() {
    super('Console command timed out');
    this.name = 'ConsoleTimeoutError';
  }
}

export class ConsoleStateUnavailableError extends Error {
  constructor() {
    super('Console state unavailable');
    this.name = 'ConsoleStateUnavailableError';
  }
}

export class ConsoleAuditUnavailableError extends Error {
  constructor() {
    super('Console audit unavailable');
    this.name = 'ConsoleAuditUnavailableError';
  }
}

export class ConsoleSessionExpiredError extends Error {
  constructor() {
    super('Console session expired');
    this.name = 'ConsoleSessionExpiredError';
  }
}

export type ConsoleAdmissionReason =
  | 'target_changed'
  | 'state_unavailable'
  | 'audit_unavailable'
  | 'not_found'
  | 'forbidden'
  | 'session_expired'
  | 'busy';

export class ConsoleAdmissionError extends Error {
  constructor(readonly reason: ConsoleAdmissionReason) {
    super(`Console admission failed: ${reason}`);
    this.name = 'ConsoleAdmissionError';
  }
}

export type ConsoleStartGateReason =
  | 'stale_authorization'
  | 'session_expired'
  | 'unavailable'
  | 'enrollment_expired'
  | 'enrollment_mismatch'
  | 'enrollment_clock_untrusted';

export class ConsoleStartGateError extends Error {
  constructor(readonly reason: ConsoleStartGateReason) {
    super(`Console start gate denied: ${reason}`);
    this.name = 'ConsoleStartGateError';
  }
}
