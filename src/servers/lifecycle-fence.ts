import { ConflictException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { serverBackups } from 'src/db/schema';

export const LIFECYCLE_LOCK_KEY = 7332;

export const BACKUP_LEASE_STATUSES = ['PENDING', 'RUNNING', 'AMBIGUOUS'] as const;

export type FenceTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

export const lockLifecycle = async (tx: FenceTx): Promise<void> => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`);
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

export const assertNoActiveBackup = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveBackup(tx, serverId)) {
    throw new ConflictException({
      error: 'BackupInProgress',
      message: 'A backup operation is in progress for this server',
    });
  }
};
