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

export type ConsoleAdmissionReason = 'target_changed' | 'state_unavailable' | 'audit_unavailable';

export class ConsoleAdmissionError extends Error {
  constructor(readonly reason: ConsoleAdmissionReason) {
    super(`Console admission failed: ${reason}`);
    this.name = 'ConsoleAdmissionError';
  }
}
