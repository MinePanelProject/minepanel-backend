export type ExtensionErrorCode =
  | 'ExtensionRevisionStale'
  | 'ExtensionUnavailable'
  | 'ExtensionQuarantined'
  | 'ExtensionBusy'
  | 'ExtensionApprovalRequired'
  | 'ExtensionProfileUnsupported'
  | 'ExtensionTargetChanged'
  | 'ExtensionDependencyConflict'
  | 'ExtensionIdempotencyConflict'
  | 'ExtensionBackupRequired'
  | 'ExtensionArtifactRejected'
  | 'ExtensionTimeout'
  | 'InsufficientResources'
  | 'ValidationError'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED';

export class ExtensionDomainError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ExtensionErrorCode,
    readonly publicMessage: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(publicMessage);
    this.name = 'ExtensionDomainError';
  }
}

export const extensionRevisionStale = (): ExtensionDomainError =>
  new ExtensionDomainError(412, 'ExtensionRevisionStale', 'Extension revision is stale');

export const extensionUnavailable = (): ExtensionDomainError =>
  new ExtensionDomainError(503, 'ExtensionUnavailable', 'Extension state unavailable');

export const extensionQuarantined = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionQuarantined', 'Extension target is quarantined');

export const extensionBusy = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionBusy', 'Extension target is busy');

export const extensionProfileUnsupported = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionProfileUnsupported', 'Extension profile unsupported');

export const extensionTargetChanged = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionTargetChanged', 'Extension target changed');

export const extensionDependencyConflict = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionDependencyConflict', 'Extension dependency conflict');

export const extensionIdempotencyConflict = (): ExtensionDomainError =>
  new ExtensionDomainError(
    409,
    'ExtensionIdempotencyConflict',
    'Idempotency key conflicts with another request',
  );

export const extensionApprovalRequired = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionApprovalRequired', 'Extension approval required');

export const extensionBackupRequired = (): ExtensionDomainError =>
  new ExtensionDomainError(409, 'ExtensionBackupRequired', 'Extension backup required');

export const extensionArtifactRejected = (): ExtensionDomainError =>
  new ExtensionDomainError(422, 'ExtensionArtifactRejected', 'Extension artifact rejected');

export const insufficientResources = (): ExtensionDomainError =>
  new ExtensionDomainError(422, 'InsufficientResources', 'Insufficient resources');

export const extensionTimeout = (): ExtensionDomainError =>
  new ExtensionDomainError(504, 'ExtensionTimeout', 'Extension operation timed out');

export const extensionRateLimited = (retryAfterSeconds?: number): ExtensionDomainError =>
  new ExtensionDomainError(429, 'RATE_LIMITED', 'Too many requests', retryAfterSeconds);

export const extensionValidation = (): ExtensionDomainError =>
  new ExtensionDomainError(400, 'ValidationError', 'Validation failed');

export const extensionNotFound = (): ExtensionDomainError =>
  new ExtensionDomainError(404, 'NOT_FOUND', 'Not Found');

export const extensionForbidden = (): ExtensionDomainError =>
  new ExtensionDomainError(403, 'FORBIDDEN', 'Extension read forbidden');

export const extensionUnauthorized = (): ExtensionDomainError =>
  new ExtensionDomainError(401, 'UNAUTHORIZED', 'Authentication required');
