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
export class RestoreNotFoundError extends Error {
  constructor() {
    super('Restore not found');
    this.name = 'RestoreNotFoundError';
  }
}
export class RestoreForbiddenError extends Error {
  constructor() {
    super('Restore forbidden');
    this.name = 'RestoreForbiddenError';
  }
}
export class RestoreTargetNotStoppedError extends Error {
  constructor() {
    super('Restore target not stopped');
    this.name = 'RestoreTargetNotStoppedError';
  }
}
export class RestoreUnsupportedProfileError extends Error {
  constructor() {
    super('Restore profile unsupported');
    this.name = 'RestoreUnsupportedProfileError';
  }
}
export class RestoreInProgressError extends Error {
  constructor() {
    super('Restore in progress');
    this.name = 'RestoreInProgressError';
  }
}
export class RestoreArtifactUnavailableError extends Error {
  constructor() {
    super('Restore artifact unavailable');
    this.name = 'RestoreArtifactUnavailableError';
  }
}
export class RestoreInsufficientResourcesError extends Error {
  constructor() {
    super('Restore insufficient resources');
    this.name = 'RestoreInsufficientResourcesError';
  }
}
export class RestoreStateUnavailableError extends Error {
  constructor() {
    super('Restore state unavailable');
    this.name = 'RestoreStateUnavailableError';
  }
}
export class RestoreIdempotencyConflictError extends Error {
  constructor() {
    super('Restore idempotency conflict');
    this.name = 'RestoreIdempotencyConflictError';
  }
}
export class RestoreRecoveryUnavailableError extends Error {
  constructor() {
    super('Restore recovery unavailable');
    this.name = 'RestoreRecoveryUnavailableError';
  }
}
export class RestoreNotRollbackReadyError extends Error {
  constructor() {
    super('Restore not rollback ready');
    this.name = 'RestoreNotRollbackReadyError';
  }
}
export class RestoreValidationError extends Error {
  constructor() {
    super('Restore validation failed');
    this.name = 'RestoreValidationError';
  }
}
export class RestoreAuthorizationLostError extends Error {
  constructor() {
    super('Restore authorization lost');
    this.name = 'RestoreAuthorizationLostError';
  }
}
export class RestoreOrientationUnknownError extends Error {
  constructor() {
    super('Restore orientation unknown');
    this.name = 'RestoreOrientationUnknownError';
  }
}
export class RestoreWorkerExitError extends Error {
  constructor(
    readonly exitCode: number,
    readonly detail: string,
  ) {
    super(`worker exit ${exitCode}: ${detail.slice(-500)}`);
    this.name = `RESTORE_WORKER_EXIT_${exitCode}`;
  }
}
