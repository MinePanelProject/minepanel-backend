export class PlayerTelemetryNotFoundError extends Error {}
export class PlayerTelemetryForbiddenError extends Error {}
export class PlayerTelemetryValidationError extends Error {}
export class PlayerTelemetryStateUnavailableError extends Error {}
export class PlayerTelemetryRateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Player telemetry rate limited');
  }
}
