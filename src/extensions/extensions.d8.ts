export const D8_BACKUP_MIN_GAP_MS = 5_000;
export const D8_BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface D8ContainerEvidence {
  readonly containerId: string;
  readonly expectedContainerId: string;
  readonly managedLabel: string | null;
  readonly serverIdLabel: string | null;
  readonly expectedServerId: string;
  readonly running: boolean;
  readonly paused: boolean;
  readonly restarting: boolean;
  readonly dead: boolean;
  readonly status: string;
  readonly pid: number;
  readonly restartPolicyName: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface D8BackupEvidence {
  readonly backupId: string;
  readonly serverId: string;
  readonly expectedServerId: string;
  readonly status: string;
  readonly containerIdAtClaim: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly dispatchAt: string;
  readonly bindingAttestedAt: string;
  readonly dbNow: string;
  readonly clockContinuityKnown: boolean;
}

export type D8EvidenceRefusal =
  | 'TARGET_MISMATCH'
  | 'NOT_STOPPED'
  | 'RUN_INVALID'
  | 'CLOCK_UNTRUSTED'
  | 'BACKUP_REQUIRED';

export type D8EvidenceDecision =
  | {
      readonly ok: true;
      readonly receipt: {
        readonly backupId: string;
        readonly containerId: string;
        readonly startedAt: string;
        readonly finishedAt: string;
      };
    }
  | { readonly ok: false; readonly reason: D8EvidenceRefusal };

const parseTime = (value: string | null): number | null => {
  if (value === null || value.length === 0 || value === '0001-01-01T00:00:00Z') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Gate A D-8 evidence seam (design §3): fail-closed last-run inference for
 * update/remove. No schema or archive change; missing/stale/contradictory
 * evidence refuses with ExtensionBackupRequired, unknown clock with
 * ExtensionUnavailable/clock refusal. Never falls back to a STOPPED row or
 * manifest timestamp.
 */
export const evaluateD8BackupEvidence = (
  container: D8ContainerEvidence,
  backup: D8BackupEvidence,
): D8EvidenceDecision => {
  if (
    container.containerId !== container.expectedContainerId ||
    container.managedLabel !== 'true' ||
    container.serverIdLabel !== container.expectedServerId ||
    backup.serverId !== backup.expectedServerId
  ) {
    return { ok: false, reason: 'TARGET_MISMATCH' };
  }
  if (
    container.running ||
    container.paused ||
    container.restarting ||
    container.dead ||
    container.pid !== 0 ||
    container.status !== 'exited' ||
    container.restartPolicyName !== 'no'
  ) {
    return { ok: false, reason: 'NOT_STOPPED' };
  }
  const runStarted = parseTime(container.startedAt);
  const runFinished = parseTime(container.finishedAt);
  if (runStarted === null || runFinished === null || runStarted >= runFinished) {
    return { ok: false, reason: 'RUN_INVALID' };
  }
  if (!backup.clockContinuityKnown) {
    return { ok: false, reason: 'CLOCK_UNTRUSTED' };
  }
  if (
    backup.status !== 'SUCCEEDED' ||
    backup.containerIdAtClaim !== container.containerId ||
    backup.startedAt === null ||
    backup.finishedAt === null
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  const backupStarted = parseTime(backup.startedAt);
  const backupFinished = parseTime(backup.finishedAt);
  const dispatchAt = parseTime(backup.dispatchAt);
  const attestedAt = parseTime(backup.bindingAttestedAt);
  const dbNow = parseTime(backup.dbNow);
  if (
    backupStarted === null ||
    backupFinished === null ||
    dispatchAt === null ||
    attestedAt === null ||
    dbNow === null
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  if (
    backupStarted <= runFinished + D8_BACKUP_MIN_GAP_MS ||
    backupStarted <= attestedAt + D8_BACKUP_MIN_GAP_MS ||
    backupStarted > backupFinished ||
    backupFinished > dbNow ||
    backupStarted < dispatchAt ||
    backupStarted - dispatchAt > D8_BACKUP_MAX_AGE_MS
  ) {
    return { ok: false, reason: 'BACKUP_REQUIRED' };
  }
  return {
    ok: true,
    receipt: {
      backupId: backup.backupId,
      containerId: container.containerId,
      startedAt: container.startedAt,
      finishedAt: container.finishedAt,
    },
  };
};
