import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import {
  serverBackups,
  serverFileEnrollment,
  serverFileOperations,
  serverRestores,
} from 'src/db/schema';

export const LIFECYCLE_LOCK_KEY = 7332;

export const ACTIVE_FILE_OPERATION_STATES = [
  'ADMITTED',
  'STAGED',
  'PUBLISH_INTENT',
  'RUNNING',
  'AMBIGUOUS',
] as const;

export const BACKUP_LEASE_STATUSES = ['PENDING', 'RUNNING', 'AMBIGUOUS'] as const;
export const RESTORE_LEASE_STATUSES = [
  'PENDING',
  'RUNNING',
  'AMBIGUOUS',
  'NEEDS_ROLLBACK',
] as const;

export type FenceTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

export const CLAIM_LOCK_TIMEOUT_MS = 250;
export const CLAIM_STATEMENT_TIMEOUT_MS = 1_000;

export const lockLifecycle = async (tx: FenceTx): Promise<void> => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`);
};

/**
 * Bounds PostgreSQL lock/statement waits for ordered claims (design §2 item 1).
 * Applied inside the transaction so SQL timeouts, not JS timers, bound waits.
 */
export const setClaimLockBudget = async (
  tx: FenceTx,
  lockTimeoutMs: number = CLAIM_LOCK_TIMEOUT_MS,
  statementTimeoutMs: number = CLAIM_STATEMENT_TIMEOUT_MS,
): Promise<void> => {
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error('invalid claim lock budget');
  }
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs <= 0) {
    throw new Error('invalid claim statement budget');
  }
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`));
  await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`));
};

/**
 * Acquires the server row FOR UPDATE after 7332, before local idle checks,
 * durable fences and CAS. A missing row still yields no lock and no update.
 */
export const lockServerRowForUpdate = async (tx: FenceTx, serverId: string): Promise<void> => {
  await tx.execute(sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`);
};

export const hasActiveBackup = async (tx: FenceTx, serverId: string): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverBackups}
    WHERE ${serverBackups.serverId} = ${serverId}
      AND ${serverBackups.status} IN ('PENDING', 'RUNNING', 'AMBIGUOUS')
    LIMIT 1
  `);

  return (rows?.length ?? 0) > 0;
};

export const hasActiveRestore = async (tx: FenceTx, serverId: string): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverRestores}
    WHERE ${serverRestores.serverId} = ${serverId}
      AND ${serverRestores.status} IN ('PENDING', 'RUNNING', 'AMBIGUOUS', 'NEEDS_ROLLBACK')
    LIMIT 1
  `);

  return (rows?.length ?? 0) > 0;
};

export const hasFileEnrollment = async (tx: FenceTx, serverId: string): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverFileEnrollment}
    WHERE ${serverFileEnrollment.serverId} = ${serverId}
      AND ${serverFileEnrollment.state} = 'ACTIVE'
    LIMIT 1
  `);
  return (rows?.length ?? 0) > 0;
};

export const hasActiveFileOperation = async (tx: FenceTx, serverId: string): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverFileOperations}
    WHERE ${serverFileOperations.serverId} = ${serverId}
      AND ${serverFileOperations.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
    LIMIT 1
  `);
  return (rows?.length ?? 0) > 0;
};

export const hasAnyActiveFileOperation = async (tx: FenceTx): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverFileOperations}
    WHERE ${serverFileOperations.state} IN (${sql.join(
      ACTIVE_FILE_OPERATION_STATES.map((state) => sql`${state}`),
      sql`, `,
    )})
    LIMIT 1
  `);
  return (rows?.length ?? 0) > 0;
};

export const hasActiveFileLease = async (tx: FenceTx, serverId: string): Promise<boolean> =>
  hasActiveFileOperation(tx, serverId);

export const hasActiveLifecycle = async (tx: FenceTx, serverId: string): Promise<boolean> =>
  (await hasActiveBackup(tx, serverId)) ||
  (await hasActiveRestore(tx, serverId)) ||
  (await hasActiveFileOperation(tx, serverId));

export const hasAnyActiveBackup = async (tx: FenceTx): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverBackups}
    WHERE ${serverBackups.status} IN ('PENDING', 'RUNNING', 'AMBIGUOUS')
    LIMIT 1
  `);
  return (rows?.length ?? 0) > 0;
};

export const hasAnyActiveRestore = async (tx: FenceTx): Promise<boolean> => {
  const rows = await tx.execute<{ present: number }>(sql`
    SELECT 1 AS present FROM ${serverRestores}
    WHERE ${serverRestores.status} IN ('PENDING', 'RUNNING', 'AMBIGUOUS', 'NEEDS_ROLLBACK')
    LIMIT 1
  `);
  return (rows?.length ?? 0) > 0;
};

export const assertNoActiveBackup = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveBackup(tx, serverId)) {
    throw new ConflictException({
      error: 'BackupInProgress',
      message: 'A backup operation is in progress for this server',
    });
  }
};

export const assertNoActiveRestore = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveRestore(tx, serverId)) {
    throw new ConflictException({
      error: 'RestoreInProgress',
      message: 'A restore operation is in progress for this server',
    });
  }
  await assertNoActiveFileOperation(tx, serverId);
};

/** Same-server backup and restore admission, and public lifecycle claims, share this fence. */
export const assertNoActiveFileOperation = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveFileOperation(tx, serverId)) {
    throw new ConflictException({
      error: 'FileOperationActive',
      message: 'A file operation is active for this server',
    });
  }
};

export const assertNoFileEnrollment = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasFileEnrollment(tx, serverId)) {
    throw new ConflictException({
      error: 'FileEnrollmentActive',
      message: 'The server is enrolled for filesystem writes',
    });
  }
};

export const assertNoActiveLifecycle = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveBackup(tx, serverId)) {
    throw new ConflictException({
      error: 'BackupInProgress',
      message: 'A backup operation is in progress for this server',
    });
  }
  if (await hasActiveRestore(tx, serverId)) {
    throw new ConflictException({
      error: 'RestoreInProgress',
      message: 'A restore operation is in progress for this server',
    });
  }
  await assertNoActiveFileOperation(tx, serverId);
};
