import { sql } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { type ModPermission, modPermissions, serverAccess, servers, users } from 'src/db/schema';

export type CallerPolicyExecutor = Pick<DrizzleDB, 'execute'>;

export type CallerPolicyRequest = Readonly<{
  userId: string;
  serverId: string;
  /** Permission required for MOD callers; null means ADMIN-only. */
  modPermission: ModPermission | null;
}>;

export type CallerPolicyServer = Readonly<{
  id: string;
  status: string;
  containerId: string | null;
}>;

export type CallerPolicySnapshot =
  | Readonly<{ kind: 'not_found' }>
  | Readonly<{ kind: 'forbidden' }>
  | Readonly<{
      kind: 'allowed';
      role: 'ADMIN' | 'MOD';
      server: CallerPolicyServer;
    }>;

type CallerPolicyRow = {
  userId: string;
  role: string;
  status: string;
  mustChangePassword: boolean;
  serverId: string | null;
  serverStatus: string | null;
  containerId: string | null;
  visible: boolean;
  hasPermission: boolean;
};

/**
 * One fresh narrow SQL snapshot for foreground caller authorization.
 * Mirrors ServersService visibility and hasModPermission semantics without
 * disclosing a hidden target as distinct from absence (design B1 §2.2).
 */
export const queryCallerPolicySnapshot = async (
  executor: CallerPolicyExecutor,
  request: CallerPolicyRequest,
): Promise<CallerPolicySnapshot> => {
  if (request.userId.length === 0 || request.serverId.length === 0) {
    return { kind: 'not_found' };
  }

  const permissionPredicate =
    request.modPermission === null
      ? sql`false`
      : sql`EXISTS (
          SELECT 1 FROM ${modPermissions} mp
          WHERE mp.user_id = u.id
            AND mp.permission = ${request.modPermission}
            AND (mp.server_id IS NULL OR mp.server_id = s.id)
        )`;

  const rows = await executor.execute<CallerPolicyRow>(sql`
    SELECT
      u.id AS "userId",
      u.role AS "role",
      u.status AS "status",
      u.must_change_password AS "mustChangePassword",
      s.id AS "serverId",
      s.status AS "serverStatus",
      s.container_id AS "containerId",
      (s.id IS NOT NULL AND s.status <> 'CREATING' AND (
        u.role = 'ADMIN'
        OR s.access_type = 'OPEN'
        OR EXISTS (
          SELECT 1 FROM ${serverAccess} sa
          WHERE sa.server_id = s.id
            AND sa.user_id = u.id
            AND sa.status = 'APPROVED'
        )
      )) AS "visible",
      ${permissionPredicate} AS "hasPermission"
    FROM ${users} u
    LEFT JOIN ${servers} s ON s.id = ${request.serverId}
    WHERE u.id = ${request.userId}
    LIMIT 1
  `);

  const row = rows[0];
  if (row === undefined) return { kind: 'forbidden' };
  if (row.visible !== true || row.serverId === null || row.serverStatus === null) {
    return { kind: 'not_found' };
  }
  if (row.role !== 'ADMIN' && row.role !== 'MOD') return { kind: 'forbidden' };
  if (row.status !== 'ACTIVE' || row.mustChangePassword !== false) {
    return { kind: 'forbidden' };
  }
  if (row.role === 'MOD' && (request.modPermission === null || row.hasPermission !== true)) {
    return { kind: 'forbidden' };
  }

  return {
    kind: 'allowed',
    role: row.role,
    server: {
      id: row.serverId,
      status: row.serverStatus,
      containerId: row.containerId,
    },
  };
};

/** Missing, malformed or expired trusted access-token expiry fails closed. */
export const isCallerCredentialExpired = (
  expiresAtEpochMs: number | undefined,
  nowEpochMs: number = Date.now(),
): boolean =>
  expiresAtEpochMs === undefined ||
  !Number.isSafeInteger(expiresAtEpochMs) ||
  expiresAtEpochMs <= 0 ||
  nowEpochMs >= expiresAtEpochMs;
