import { and, eq, isNull, or, type SQL } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { type ModPermission, modPermissions } from 'src/db/schema';

export type ModPermissionLookup = Readonly<{
  userId: string;
  permission: ModPermission;
  serverId?: string;
}>;

/**
 * DB-fresh PBAC lookup shared by PermissionsGuard and the console broker.
 * A missing serverId means global-only; an empty serverId is invalid and
 * returns false (never a global grant); a present non-empty serverId accepts
 * either a global grant or a grant scoped to that server.
 */
export const hasModPermission = async (
  db: Pick<DrizzleDB, 'select'>,
  lookup: ModPermissionLookup,
): Promise<boolean> => {
  const { userId, permission, serverId } = lookup;

  if (serverId !== undefined && serverId.length === 0) {
    return false;
  }

  const conditions = [eq(modPermissions.userId, userId), eq(modPermissions.permission, permission)];

  if (serverId !== undefined) {
    conditions.push(
      // SAFETY: drizzle's or() only returns undefined for an empty argument list;
      // both permission operands are always present here.
      or(isNull(modPermissions.serverId), eq(modPermissions.serverId, serverId)) as SQL,
    );
  } else {
    conditions.push(isNull(modPermissions.serverId));
  }

  const [row] = await db
    .select()
    .from(modPermissions)
    .where(and(...conditions))
    .limit(1);

  return row !== undefined;
};
