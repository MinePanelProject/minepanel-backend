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

export const extensionValidation = (): ExtensionDomainError =>
  new ExtensionDomainError(400, 'ValidationError', 'Validation failed');

export const extensionNotFound = (): ExtensionDomainError =>
  new ExtensionDomainError(404, 'NOT_FOUND', 'Not Found');

export const extensionForbidden = (): ExtensionDomainError =>
  new ExtensionDomainError(403, 'FORBIDDEN', 'Extension read forbidden');

export const extensionUnauthorized = (): ExtensionDomainError =>
  new ExtensionDomainError(401, 'UNAUTHORIZED', 'Authentication required');
