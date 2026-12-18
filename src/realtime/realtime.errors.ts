export class ConsoleSessionInvalidError extends Error {
  constructor() {
    super('Console session invalid');
    this.name = 'ConsoleSessionInvalidError';
  }
}

export class StreamValidationError extends Error {
  constructor() {
    super('Invalid streaming request');
    this.name = 'StreamValidationError';
  }
}

export class ConsoleStreamForbiddenError extends Error {
  constructor() {
    super('Console stream forbidden');
    this.name = 'ConsoleStreamForbiddenError';
  }
}

export class ConsoleStreamNotFoundError extends Error {
  constructor() {
    super('Console stream target not found');
    this.name = 'ConsoleStreamNotFoundError';
  }
}

export class ConsoleStreamTargetUnavailableError extends Error {
  constructor() {
    super('Console stream target unavailable');
    this.name = 'ConsoleStreamTargetUnavailableError';
  }
}

export class ConsoleStreamRateLimitError extends Error {
  constructor() {
    super('Console stream rate limit exceeded');
    this.name = 'ConsoleStreamRateLimitError';
  }
}

export class ConsoleStreamStateUnavailableError extends Error {
  constructor() {
    super('Console stream state unavailable');
    this.name = 'ConsoleStreamStateUnavailableError';
  }
}

export class ConsoleStreamSourceError extends Error {
  constructor(readonly code: 'SOURCE_UNAVAILABLE' | 'SOURCE_LIMIT') {
    super('Console stream source error');
    this.name = 'ConsoleStreamSourceError';
  }
}
