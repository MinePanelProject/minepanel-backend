export class BackupValidationError extends Error {}
export class BackupNotFoundError extends Error {}
export class BackupForbiddenError extends Error {}
export class BackupNotStoppedError extends Error {}
export class BackupBusyError extends Error {}
export class BackupRateLimitedError extends Error {}
export class BackupInsufficientResourcesError extends Error {}
export class BackupHelperUnavailableError extends Error {}
export class BackupDockerUnavailableError extends Error {}
export class BackupStateUnavailableError extends Error {}
export class BackupArtifactUnavailableError extends Error {}
export class BackupNotReadyError extends Error {}
export class DownloadSessionInvalidError extends Error {}
export class DownloadSessionExpiringError extends Error {}
export class RestoreNotFoundError extends Error {}
export class RestoreForbiddenError extends Error {}
export class RestoreTargetNotStoppedError extends Error {}
export class RestoreUnsupportedProfileError extends Error {}
export class RestoreInProgressError extends Error {}
export class RestoreArtifactUnavailableError extends Error {}
export class RestoreInsufficientResourcesError extends Error {}
export class RestoreStateUnavailableError extends Error {}
export class RestoreIdempotencyConflictError extends Error {}
export class RestoreRecoveryUnavailableError extends Error {}
export class RestoreNotRollbackReadyError extends Error {}
export class RestoreValidationError extends Error {}
export class RestoreAuthorizationLostError extends Error {}
export class RestoreOrientationUnknownError extends Error {}
export class RestoreWorkerExitError extends Error {
  constructor(
    readonly exitCode: number,
    readonly detail: string,
  ) {
    super(`worker exit ${exitCode}: ${detail.slice(-500)}`);
    this.name = `RESTORE_WORKER_EXIT_${exitCode}`;
  }
}
