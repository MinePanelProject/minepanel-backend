import { ConflictException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { serverBackups } from 'src/db/schema';

export const LIFECYCLE_LOCK_KEY = 7332;

export const BACKUP_LEASE_STATUSES = ['PENDING', 'RUNNING', 'AMBIGUOUS'] as const;

export type FenceTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

export const lockLifecycle = async (tx: FenceTx): Promise<void> => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LIFECYCLE_LOCK_KEY})`);
};

export const hasActiveBackup = async (tx: FenceTx, serverId: string): Promise<boolean> => {
  const [row] = await tx
    .select({ id: serverBackups.id })
    .from(serverBackups)
    .where(
      and(
        eq(serverBackups.serverId, serverId),
        inArray(serverBackups.status, [...BACKUP_LEASE_STATUSES]),
      ),
    )
    .limit(1);

  return row !== undefined;
};

export const assertNoActiveBackup = async (tx: FenceTx, serverId: string): Promise<void> => {
  if (await hasActiveBackup(tx, serverId)) {
    throw new ConflictException({
      error: 'BackupInProgress',
      message: 'A backup operation is in progress for this server',
    });
  }
};
