import { sql } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { type ModPermission, modPermissions, serverAccess, servers, users } from 'src/db/schema';
import {
  buildServerTargetTupleFromFields,
  type ServerTargetTuple,
} from 'src/servers/target-identity';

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
      target: ServerTargetTuple | null;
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
  provider: string | null;
  version: string | null;
  port: number | null;
  maxPlayers: number | null;
  difficulty: string | null;
  gamemode: string | null;
  pvp: boolean | null;
  memoryLimitMb: number | null;
  motd: string | null;
  levelSeed: string | null;
  onlineMode: boolean | null;
  viewDistance: number | null;
  allowFlight: boolean | null;
  worldPath: string | null;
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
      s.provider AS "provider",
      s.version AS "version",
      s.port AS "port",
      s.max_players AS "maxPlayers",
      s.difficulty AS "difficulty",
      s.gamemode AS "gamemode",
      s.pvp AS "pvp",
      s.memory_limit_mb AS "memoryLimitMb",
      s.motd AS "motd",
      s.level_seed AS "levelSeed",
      s.online_mode AS "onlineMode",
      s.view_distance AS "viewDistance",
      s.allow_flight AS "allowFlight",
      s.world_path AS "worldPath",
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

  // SAFETY: the SQL projection selects the exact servers target-tuple columns;
  // buildServerTargetTupleFromFields validates the raw values before any decision.
  const target = buildServerTargetTupleFromFields({
    id: row.serverId,
    containerId: row.containerId,
    status: row.serverStatus,
    provider: row.provider,
    version: row.version,
    port: row.port,
    maxPlayers: row.maxPlayers,
    difficulty: row.difficulty,
    gamemode: row.gamemode,
    pvp: row.pvp,
    memoryLimitMb: row.memoryLimitMb,
    motd: row.motd,
    levelSeed: row.levelSeed,
    onlineMode: row.onlineMode,
    viewDistance: row.viewDistance,
    allowFlight: row.allowFlight,
    worldPath: row.worldPath,
  });

  return {
    kind: 'allowed',
    role: row.role,
    server: {
      id: row.serverId,
      status: row.serverStatus,
      containerId: row.containerId,
    },
    target,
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
