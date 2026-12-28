import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

const xid8 = customType<{ data: string; driverData: string }>({
  dataType: () => 'xid8',
});

// --- Enums ---

export const roleEnum = pgEnum('role', ['ADMIN', 'MOD', 'USER']);
export const serverProviderEnum = pgEnum('server_provider', [
  'VANILLA',
  'PAPER',
  'PURPUR',
  'FABRIC',
  'FORGE',
]);
export const serverStatusEnum = pgEnum('server_status', [
  'STOPPED',
  'CREATING',
  'STARTING',
  'RUNNING',
  'STOPPING',
  'ERROR',
]);
export const DifficultyEnum = pgEnum('server_difficulty', ['PEACEFUL', 'EASY', 'NORMAL', 'HARD']);
export const GamemodeEnum = pgEnum('server_gamemode', [
  'SURVIVAL',
  'CREATIVE',
  'ADVENTURE',
  'SPECTATOR',
]);
export const accessTypeEnum = pgEnum('access_type', ['OPEN', 'REQUEST', 'PRIVATE']);
export const serverAccessStatusEnum = pgEnum('server_access_status', ['PENDING', 'APPROVED']);
export const modPermissionEnum = pgEnum('mod_permission', [
  'SERVER_LIFECYCLE',
  'SERVER_CONFIG',
  'PLUGIN_MANAGEMENT',
  'WHITELIST_MANAGEMENT',
  'USER_MANAGEMENT',
  'FILE_MANAGER',
  'SERVER_CONSOLE_EXECUTE',
  'SERVER_CONSOLE_READ',
  'SERVER_PLAYER_TELEMETRY_READ',
  'SERVER_PLAYER_ROSTER_READ',
  'SERVER_PLAYER_BAN',
  'SERVER_PLAYER_PARDON',
  'SERVER_PLAYER_KICK',
]);

export const userStatusEnum = pgEnum('user_status', ['ACTIVE', 'PENDING', 'BANNED']);

export const actorTypeEnum = pgEnum('actor_type', ['USER', 'SYSTEM', 'AGENT']);
export const auditOutcomeEnum = pgEnum('audit_outcome', ['SUCCESS', 'FAILURE']);

// --- JSON metadata ---

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type EventMetadata = { [key: string]: JsonValue };

// --- Tables ---

export const users = pgTable(
  'users',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    email: varchar('email', { length: 254 }).notNull().unique(),
    emailRevision: integer('email_revision').default(1).notNull(),
    username: varchar('username', { length: 32 }).notNull().unique(),
    passwordHash: text('password_hash'),
    googleId: text('google_id').unique(),
    githubId: text('github_id').unique(),
    role: roleEnum('role').default('USER').notNull(),
    status: userStatusEnum('status').default('ACTIVE').notNull(),
    totpSecret: text('totp_secret'),
    totpEnabled: boolean('totp_enabled').default(false).notNull(),
    totpBackupCodes: text('totp_backup_codes'),
    tempPasswordHash: text('temp_password_hash'),
    tempPasswordExpiresAt: timestamp('temp_password_expires_at'),
    mustChangePassword: boolean('must_change_password').default(false).notNull(),
    minecraftUUID: text('minecraft_uuid').unique(),
    minecraftName: text('minecraft_name'),
    minecraftVerified: boolean('minecraft_verified').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  () => [
    index('users_minecraft_uuid_normalized_idx')
      .on(sql`lower(replace(minecraft_uuid, '-', ''))`)
      .where(
        sql`minecraft_uuid ~* '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$'`,
      ),
  ],
);

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    tokenIdHash: text('token_id_hash').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    unique('refresh_tokens_token_id_hash_unique').on(table.tokenIdHash),
    index('refresh_tokens_user_id_idx').on(table.userId),
    index('refresh_tokens_expires_at_idx').on(table.expiresAt),
  ],
);

export const oauthChallenges = pgTable(
  'oauth_challenges',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    provider: text('provider').notNull(),
    challengeHash: text('challenge_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('oauth_challenges_challenge_hash_unique').on(table.challengeHash),
    index('oauth_challenges_expires_at_idx').on(table.expiresAt),
    check('oauth_challenges_provider_check', sql`${table.provider} = 'google'`),
  ],
);

export const setupState = pgTable('setup_state', {
  id: text('id').primaryKey().default('singleton'),
  initialAdminCreated: boolean('initial_admin_created').default(false).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => new Date()),
});

export const servers = pgTable('servers', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull(),
  provider: serverProviderEnum('provider').notNull(),
  version: text('version').notNull(),
  port: integer('port').notNull().unique(),
  containerId: text('container_id').unique(),
  status: serverStatusEnum('status').default('STOPPED').notNull(),
  maxPlayers: integer('max_players').default(20).notNull(),
  difficulty: DifficultyEnum('difficulty').default('NORMAL').notNull(),
  gamemode: GamemodeEnum('gamemode').default('SURVIVAL').notNull(),
  pvp: boolean('pvp').default(true).notNull(),
  memoryLimitMb: integer('memory_limit_mb').default(2048).notNull(),
  motd: text('motd'),
  levelSeed: text('level_seed'),
  onlineMode: boolean('online_mode').default(true).notNull(),
  viewDistance: integer('view_distance').default(10).notNull(),
  allowFlight: boolean('allow_flight').default(false).notNull(),
  worldPath: text('world_path'),
  rconPassword: text('rcon_password'),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id),
  accessType: accessTypeEnum('access_type').default('OPEN').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => new Date()),
});

export const serverAccess = pgTable(
  'server_access',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    status: serverAccessStatusEnum('status').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    approvedAt: timestamp('approved_at'),
  },
  (table) => [
    unique('server_access_user_id_server_id_unique').on(table.userId, table.serverId),
    index('server_access_server_id_status_created_at_id_idx').on(
      table.serverId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index('server_access_user_id_server_id_idx').on(table.userId, table.serverId),
    check(
      'server_access_status_approved_at_total_check',
      sql`(${table.status} = 'PENDING' AND ${table.approvedAt} IS NULL) OR (${table.status} = 'APPROVED' AND ${table.approvedAt} IS NOT NULL)`,
    ),
  ],
);

export const modPermissions = pgTable(
  'mod_permissions',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permission: modPermissionEnum('permission').notNull(),
    serverId: text('server_id').references(() => servers.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('mod_permissions_user_permission_unique_idx')
      .on(table.userId, table.permission)
      .where(sql`${table.serverId} IS NULL`),
    unique('mod_permissions_user_permission_server_unique').on(
      table.userId,
      table.permission,
      table.serverId,
    ),
    index('mod_permissions_server_id_idx').on(table.serverId),
    index('mod_permissions_user_permission_server_lookup_idx').on(
      table.userId,
      table.permission,
      table.serverId,
    ),
  ],
);

// Phase 2A foundations: append-only audit log and framework-neutral system events.
// No foreign keys are declared on actor/target ids on purpose: deleting a user
// or server must never mutate or delete historical records.
export const backupStatusEnum = pgEnum('backup_status', [
  'PENDING',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
]);

export const serverBackups = pgTable(
  'server_backups',
  {
    id: uuid('id').primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    requestId: text('request_id'),
    idempotencyKey: uuid('idempotency_key').notNull(),
    containerIdAtClaim: text('container_id_at_claim'),
    minecraftVersionAtClaim: text('minecraft_version_at_claim').notNull(),
    archiveBudgetBytes: bigint('archive_budget_bytes', { mode: 'number' }).notNull(),
    status: backupStatusEnum('status').notNull(),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
    archiveBytes: bigint('archive_bytes', { mode: 'number' }),
    sourceBytes: bigint('source_bytes', { mode: 'number' }),
    largestFileBytes: bigint('largest_file_bytes', { mode: 'number' }),
    entryCount: integer('entry_count'),
    archiveSha256: text('archive_sha256'),
    manifestKey: text('manifest_key'),
    manifestSha256: text('manifest_sha256'),
    errorCode: text('error_code'),
  },
  (table) => [
    uniqueIndex('server_backups_idempotency_idx').on(
      table.serverId,
      table.actorId,
      table.idempotencyKey,
    ),
    index('server_backups_server_created_idx').on(table.serverId, table.createdAt, table.id),
    index('server_backups_status_idx').on(table.status),
  ],
);

export const restoreStatusEnum = pgEnum('restore_status', [
  'PENDING',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
  'NEEDS_ROLLBACK',
  'ROLLED_BACK',
]);

export const restorePhaseEnum = pgEnum('restore_phase', [
  'ADMITTED',
  'EXTRACTING',
  'STAGED',
  'EXCHANGE_INTENT',
  'SWAPPED',
  'START_INTENT',
  'VERIFYING',
  'BOOT_PROVED',
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
  'NEEDS_ROLLBACK',
  'ROLLED_BACK',
]);

export const serverRestores = pgTable(
  'server_restores',
  {
    id: uuid('id').primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    backupId: uuid('backup_id')
      .notNull()
      .references(() => serverBackups.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').notNull(),
    requestId: text('request_id'),
    idempotencyKey: uuid('idempotency_key').notNull(),
    backupManifestSha256: text('backup_manifest_sha256').notNull(),
    backupArchiveSha256: text('backup_archive_sha256').notNull(),
    backupArchiveBytes: bigint('backup_archive_bytes', { mode: 'number' }).notNull(),
    capturedContainerId: text('captured_container_id'),
    capturedTargetGeneration: text('captured_target_generation'),
    stageSlotId: uuid('stage_slot_id').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    phase: restorePhaseEnum('phase').notNull(),
    status: restoreStatusEnum('status').notNull(),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
    intentId: uuid('intent_id'),
    resultId: uuid('result_id'),
    errorCode: text('error_code'),
  },
  (table) => [
    uniqueIndex('server_restores_idempotency_idx').on(
      table.serverId,
      table.actorId,
      table.idempotencyKey,
    ),
    index('server_restores_server_status_idx').on(table.serverId, table.status),
    uniqueIndex('server_restores_host_slot_idx')
      .on(sql`(true)`)
      .where(sql`${table.status} IN ('PENDING', 'RUNNING', 'AMBIGUOUS', 'NEEDS_ROLLBACK')`),
    check('server_restores_attempts_nonnegative_check', sql`${table.attempts} >= 0`),
    check(
      'server_restores_counters_nonnegative_check',
      sql`${table.backupArchiveBytes} >= 0 AND (${table.errorCode} IS NULL OR length(${table.errorCode}) <= 64)`,
    ),
  ],
);

export const playerOnlineStateEnum = pgEnum('player_online_state', [
  'fresh',
  'stale',
  'starting',
  'unavailable',
  'unsupported',
  'notRunning',
  'capacityLimited',
]);

export const playerEventsStateEnum = pgEnum('player_events_state', [
  'observing',
  'starting',
  'unavailable',
  'unsupported',
  'notRunning',
  'capacityLimited',
]);

export const playerEventKindEnum = pgEnum('player_event_kind', ['join', 'leave']);

export const playerCollectionState = pgTable(
  'player_collection_state',
  {
    serverId: text('server_id')
      .primaryKey()
      .references(() => servers.id, { onDelete: 'cascade' }),
    generation: integer('generation').default(0).notNull(),
    onlineState: playerOnlineStateEnum('online_state').default('starting').notNull(),
    onlineCount: integer('online_count'),
    onlineObservedAt: timestamp('online_observed_at', { withTimezone: true }),
    eventsState: playerEventsStateEnum('events_state').default('starting').notNull(),
    eventsCoverageSince: timestamp('events_coverage_since', { withTimezone: true }),
    eventsLastVerifiedAt: timestamp('events_last_verified_at', { withTimezone: true }),
    retainedFrom: timestamp('retained_from', { withTimezone: true }),
    statsCoverageSince: timestamp('stats_coverage_since', { withTimezone: true }),
    currentSegmentId: uuid('current_segment_id'),
    currentRunIdentity: text('current_run_identity'),
    collectorSessionId: text('collector_session_id'),
    lastEventSequence: bigint('last_event_sequence', { mode: 'number' }).default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check(
      'player_collection_state_counts_check',
      sql`${table.generation} >= 0 AND ${table.lastEventSequence} >= 0 AND (${table.onlineCount} IS NULL OR ${table.onlineCount} >= 0)`,
    ),
    index('player_collection_state_updated_at_idx').on(table.updatedAt),
  ],
);

export const playerObservationSegments = pgTable(
  'player_observation_segments',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    sequence: bigint('sequence', { mode: 'number' }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    parserProfile: text('parser_profile').notNull(),
    runIdentity: text('run_identity'),
    collectorSessionId: text('collector_session_id'),
    containerId: text('container_id'),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('player_observation_segments_server_sequence_unique').on(table.serverId, table.sequence),
    index('player_observation_segments_server_started_at_idx').on(
      table.serverId,
      table.startedAt,
      table.id,
    ),
    index('player_observation_segments_ended_at_idx').on(table.endedAt),
    index('player_observation_segments_ended_at_id_idx').on(table.endedAt, table.id),
    check('player_observation_segments_sequence_nonnegative_check', sql`${table.sequence} >= 0`),
    check(
      'player_observation_segments_end_check',
      sql`((${table.endedAt} IS NULL AND ${table.endReason} IS NULL) OR (${table.endedAt} IS NOT NULL AND ${table.endReason} IS NOT NULL)) AND (${table.endedAt} IS NULL OR ${table.endedAt} >= ${table.startedAt})`,
    ),
  ],
);

export const playerCollectorLease = pgTable(
  'player_collector_lease',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    bootId: text('boot_id').notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index('player_collector_lease_expires_at_idx').on(table.expiresAt),
    check(
      'player_collector_lease_singleton_check',
      sql`${table.id} = 'singleton' AND ${table.generation} >= 0 AND ${table.expiresAt} > ${table.heartbeatAt}`,
    ),
  ],
);

export const playerSessions = pgTable(
  'player_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    nameKey: varchar('name_key', { length: 16 }).notNull(),
    playerName: varchar('player_name', { length: 16 }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    quality: text('quality').notNull(),
    closureCode: text('closure_code'),
    startSegmentId: text('start_segment_id'),
    endSegmentId: text('end_segment_id'),
    startSeq: bigint('start_seq', { mode: 'number' }),
    endSeq: bigint('end_seq', { mode: 'number' }),
    durationMs: bigint('duration_ms', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    uniqueIndex('player_sessions_open_server_name_unique')
      .on(table.serverId, table.nameKey)
      .where(sql`${table.endedAt} is null`),
    index('player_sessions_server_ended_at_idx').on(table.serverId, table.endedAt),
    index('player_sessions_ended_at_id_idx')
      .on(table.endedAt, table.id)
      .where(sql`${table.endedAt} is not null`),
    index('player_sessions_server_name_ended_at_idx').on(
      table.serverId,
      table.nameKey,
      table.endedAt,
    ),
    check(
      'player_sessions_quality_check',
      sql`(${table.endedAt} is null AND ${table.quality} = 'open' AND ${table.closureCode} IS NULL) OR (${table.endedAt} IS NOT NULL AND ${table.quality} IN ('complete','partial') AND ${table.closureCode} IS NOT NULL AND ${table.closureCode} IN ('complete','left_censored','right_censored','superseded','capacity'))`,
    ),
    check(
      'player_sessions_time_check',
      sql`${table.endedAt} IS NULL OR ${table.startedAt} IS NULL OR ${table.endedAt} >= ${table.startedAt}`,
    ),
    check(
      'player_sessions_name_check',
      sql`${table.playerName} ~ '^[A-Za-z0-9_]{1,16}$' AND ${table.nameKey} = lower(${table.playerName})`,
    ),
    check(
      'player_sessions_duration_check',
      sql`(${table.quality} = 'complete' AND ${table.durationMs} IS NOT NULL AND ${table.durationMs} >= 0) OR (${table.quality} <> 'complete' AND ${table.durationMs} IS NULL)`,
    ),
  ],
);

export const playerTelemetryCleanup = pgTable(
  'player_telemetry_cleanup',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
    lastStartedAt: timestamp('last_started_at', { withTimezone: true }),
    lastFinishedAt: timestamp('last_finished_at', { withTimezone: true }),
    oldestExpiredAt: timestamp('oldest_expired_at', { withTimezone: true }),
    lastDeletedEvents: integer('last_deleted_events').default(0).notNull(),
    lastDeletedSegments: integer('last_deleted_segments').default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check(
      'player_telemetry_cleanup_singleton_check',
      sql`${table.id} = 'singleton' AND ${table.generation} >= 0 AND ${table.lastDeletedEvents} >= 0 AND ${table.lastDeletedSegments} >= 0`,
    ),
  ],
);

export const playerEvents = pgTable(
  'player_events',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    segmentId: uuid('segment_id').notNull(),
    inputOrdinal: integer('input_ordinal').notNull(),
    kind: playerEventKindEnum('kind').notNull(),
    playerName: varchar('player_name', { length: 16 }).notNull(),
    normalizedName: varchar('normalized_name', { length: 16 }).notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('player_events_server_seq_unique').on(table.serverId, table.seq),
    unique('player_events_server_segment_ordinal_unique').on(
      table.serverId,
      table.segmentId,
      table.inputOrdinal,
    ),
    index('player_events_server_observed_at_idx').on(table.serverId, table.observedAt, table.seq),
    index('player_events_server_kind_observed_at_idx').on(
      table.serverId,
      table.kind,
      table.observedAt,
      table.seq,
    ),
    index('player_events_observed_at_idx').on(table.observedAt),
    index('player_events_observed_at_id_idx').on(table.observedAt, table.id),
    check(
      'player_events_seq_nonnegative_check',
      sql`${table.seq} >= 0 AND ${table.inputOrdinal} >= 0`,
    ),
    check(
      'player_events_name_check',
      sql`${table.playerName} ~ '^[A-Za-z0-9_]{1,16}$' AND ${table.normalizedName} = lower(${table.playerName})`,
    ),
  ],
);

export const schedulerControl = pgTable(
  'scheduler_control',
  {
    id: text('id').primaryKey(),
    plannerOwnerId: text('planner_owner_id'),
    plannerEpoch: bigint('planner_epoch', { mode: 'number' }).default(0).notNull(),
    plannerLeaseExpiresAt: timestamp('planner_lease_expires_at', { withTimezone: true }),
    fairnessCursor: text('fairness_cursor'),
    lastPlannerAt: timestamp('last_planner_at', { withTimezone: true }),
    lastMaintenanceAt: timestamp('last_maintenance_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check(
      'scheduler_control_singleton_check',
      sql`${table.id} = 'singleton' AND ${table.plannerEpoch} >= 0`,
    ),
  ],
);

export const schedulerDefinitions = pgTable(
  'scheduler_definitions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    serverId: text('server_id').notNull(),
    taskType: text('task_type').notNull(),
    handlerVersion: integer('handler_version').default(1).notNull(),
    input: jsonb('input').default({}).notNull(),
    revision: integer('revision').default(1).notNull(),
    state: text('state').default('ACTIVE').notNull(),
    createdBy: text('created_by').notNull(),
    authorityUserId: text('authority_user_id').notNull(),
    cadenceKind: text('cadence_kind').default('INTERVAL').notNull(),
    intervalMinutes: integer('interval_minutes').notNull(),
    timeZone: text('time_zone').default('UTC').notNull(),
    anchorAt: timestamp('anchor_at', { withTimezone: true }).notNull(),
    nextNominalAt: timestamp('next_nominal_at', { withTimezone: true }),
    highWaterAt: timestamp('high_water_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check(
      'scheduler_definitions_task_check',
      sql`((${table.taskType} = 'SERVER_CHECK' AND ${table.intervalMinutes} BETWEEN 60 AND 10080) OR (${table.taskType} = 'SERVER_BACKUP' AND ${table.intervalMinutes} BETWEEN 1440 AND 10080)) AND ${table.handlerVersion} = 1`,
    ),
    check(
      'scheduler_definitions_state_check',
      sql`${table.state} IN ('ACTIVE','PAUSED','SUSPENDED','DELETED')`,
    ),
    check(
      'scheduler_definitions_cadence_check',
      sql`${table.cadenceKind} = 'INTERVAL' AND ${table.intervalMinutes} BETWEEN 60 AND 10080`,
    ),
    check('scheduler_definitions_revision_check', sql`${table.revision} >= 1`),
    index('scheduler_definitions_due_idx').on(table.state, table.nextNominalAt),
    index('scheduler_definitions_server_idx').on(table.serverId, table.createdAt, table.id),
    uniqueIndex('scheduler_definitions_one_backup')
      .on(table.taskType)
      .where(sql`${table.taskType} = 'SERVER_BACKUP' AND ${table.state} <> 'DELETED'`),
  ],
);

export const schedulerRuns = pgTable(
  'scheduler_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    scheduleId: uuid('schedule_id').notNull(),
    serverId: text('server_id').notNull(),
    origin: text('origin').notNull(),
    definitionRevision: integer('definition_revision').notNull(),
    taskType: text('task_type').notNull(),
    handlerVersion: integer('handler_version').notNull(),
    inputSnapshot: jsonb('input_snapshot').default({}).notNull(),
    authorityUserId: text('authority_user_id').notNull(),
    requestId: uuid('request_id'),
    nominalAt: timestamp('nominal_at', { withTimezone: true }).notNull(),
    readyAt: timestamp('ready_at', { withTimezone: true }).notNull(),
    startBy: timestamp('start_by', { withTimezone: true }).notNull(),
    state: text('state').default('QUEUED').notNull(),
    reason: text('reason'),
    resultCode: text('result_code'),
    result: jsonb('result'),
    attempts: integer('attempts').default(0).notNull(),
    workerId: uuid('worker_id'),
    generation: bigint('generation', { mode: 'number' }).default(0).notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    scheduledBackupId: uuid('scheduled_backup_id').references(() => serverBackups.id, {
      onDelete: 'restrict',
    }),
    dispatchPermitAt: timestamp('dispatch_permit_at', { withTimezone: true }),
    domainDeadlineAt: timestamp('domain_deadline_at', { withTimezone: true }),
    backupAdmittedAt: timestamp('backup_admitted_at', { withTimezone: true }),
    firstNominalAt: timestamp('first_nominal_at', { withTimezone: true }),
    lastNominalAt: timestamp('last_nominal_at', { withTimezone: true }),
    missedCount: integer('missed_count').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'scheduler_runs_task_check',
      sql`${table.taskType} IN ('SERVER_CHECK','SERVER_BACKUP') AND ${table.handlerVersion} = 1`,
    ),
    check(
      'scheduler_runs_origin_check',
      sql`${table.origin} IN ('SCHEDULED','MANUAL','MISSED_RANGE')`,
    ),
    check(
      'scheduler_runs_state_check',
      sql`${table.state} IN ('QUEUED','RUNNING','AWAITING_DOMAIN','RETRY_WAIT','SUCCEEDED','FAILED','SKIPPED','CANCELLED','AMBIGUOUS','EXPIRED')`,
    ),
    check(
      'scheduler_runs_attempts_check',
      sql`${table.attempts} >= 0 AND ${table.attempts} <= 3 AND ${table.generation} >= 0`,
    ),
    uniqueIndex('scheduler_runs_scheduled_occurrence_unique')
      .on(table.scheduleId, table.nominalAt)
      .where(sql`${table.origin} = 'SCHEDULED'`),
    uniqueIndex('scheduler_runs_missed_range_unique')
      .on(table.scheduleId, table.firstNominalAt)
      .where(sql`${table.origin} = 'MISSED_RANGE'`),
    uniqueIndex('scheduler_runs_one_scheduled_outstanding')
      .on(table.scheduleId)
      .where(
        sql`${table.origin} = 'SCHEDULED' AND ${table.state} IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN','AMBIGUOUS')`,
      ),
    uniqueIndex('scheduler_runs_one_manual_outstanding')
      .on(table.scheduleId)
      .where(
        sql`${table.origin} = 'MANUAL' AND ${table.state} IN ('QUEUED','RETRY_WAIT','RUNNING','AWAITING_DOMAIN','AMBIGUOUS')`,
      ),
    uniqueIndex('scheduler_runs_one_running_per_server')
      .on(table.serverId)
      .where(sql`${table.state} IN ('RUNNING','AWAITING_DOMAIN','AMBIGUOUS')`),
    index('scheduler_runs_ready_idx').on(table.readyAt, table.nominalAt, table.id),
    index('scheduler_runs_lease_idx').on(table.leaseExpiresAt),
    index('scheduler_runs_history_idx').on(table.scheduleId, table.createdAt, table.id),
    index('scheduler_runs_finished_idx').on(table.finishedAt),
    uniqueIndex('scheduler_runs_scheduled_backup_unique').on(table.scheduledBackupId),
    index('scheduler_runs_backup_admission_idx')
      .on(table.serverId, table.backupAdmittedAt)
      .where(sql`${table.taskType} = 'SERVER_BACKUP' AND ${table.backupAdmittedAt} IS NOT NULL`),
    check(
      'scheduler_runs_permit_state_check',
      sql`(${table.state} = 'AWAITING_DOMAIN' AND ${table.dispatchPermitAt} IS NOT NULL) OR (${table.state} <> 'AWAITING_DOMAIN' AND (${table.dispatchPermitAt} IS NULL OR ${table.state} IN ('AMBIGUOUS','SUCCEEDED','FAILED','SKIPPED','CANCELLED')))`,
    ),
    check(
      'scheduler_runs_backup_link_check',
      sql`${table.state} <> 'AWAITING_DOMAIN' OR ${table.scheduledBackupId} IS NOT NULL`,
    ),
  ],
);

export const schedulerRequests = pgTable(
  'scheduler_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    actorId: text('actor_id').notNull(),
    serverId: text('server_id').notNull(),
    operation: text('operation').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    inputHash: text('input_hash').notNull(),
    targetId: uuid('target_id'),
    resultStatus: integer('result_status'),
    resultBody: jsonb('result_body'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('scheduler_requests_key_unique').on(
      table.actorId,
      table.serverId,
      table.operation,
      table.idempotencyKey,
    ),
    index('scheduler_requests_expiry_idx').on(table.expiresAt),
    check('scheduler_requests_operation_check', sql`${table.operation} IN ('CREATE','RUN_NOW')`),
  ],
);

export const serverFileEnrollment = pgTable(
  'server_file_enrollment',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id').notNull().unique(),
    workspaceIdentity: text('workspace_identity').notNull(),
    profile: text('profile').default('files-v1').notNull(),
    state: text('state').default('ACTIVE').notNull(),
    epoch: integer('epoch').default(1).notNull(),
    helperEpoch: text('helper_epoch'),
    workspaceDevice: text('workspace_device'),
    workspaceInode: text('workspace_inode'),
    enrolledBy: text('enrolled_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'server_file_enrollment_singleton_check',
      sql`${table.id} = 'singleton' AND ${table.epoch} >= 1 AND ${table.state} IN ('ACTIVE','RETIRED')`,
    ),
    check(
      'server_file_enrollment_workspace_check',
      sql`${table.workspaceIdentity} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' AND ${table.profile} = 'files-v1' AND ((state = 'ACTIVE' AND retired_at IS NULL) OR (state = 'RETIRED' AND retired_at IS NOT NULL))`,
    ),
  ],
);

export const serverFileOperations = pgTable(
  'server_file_operations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    serverId: text('server_id').notNull(),
    actorId: text('actor_id').notNull(),
    requestId: text('request_id'),
    idempotencyKey: uuid('idempotency_key').notNull(),
    name: varchar('name', { length: 67 }).notNull(),
    kind: text('kind').notNull(),
    expectedEtag: text('expected_etag'),
    expectedAbsent: boolean('expected_absent').default(false).notNull(),
    capturedServerId: text('captured_server_id').notNull(),
    capturedContainerId: text('captured_container_id'),
    capturedWorkspace: text('captured_workspace').notNull(),
    capturedProof: text('captured_proof'),
    capturedRunId: text('captured_run_id'),
    epoch: integer('epoch').notNull(),
    stageDigest: text('stage_digest'),
    stageCount: bigint('stage_count', { mode: 'number' }),
    state: text('state').default('ADMITTED').notNull(),
    reason: text('reason'),
    generation: bigint('generation', { mode: 'number' }).default(0).notNull(),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('server_file_operations_idempotency_unique').on(
      table.serverId,
      table.actorId,
      table.idempotencyKey,
    ),
    uniqueIndex('server_file_operations_one_active')
      .on(table.serverId)
      .where(sql`${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`),
    index('server_file_operations_history_idx').on(table.serverId, table.createdAt, table.id),
    index('server_file_operations_expiry_idx').on(table.finishedAt),
    index('server_file_operations_actor_rate_idx').on(table.actorId, table.createdAt),
    check('server_file_operations_kind_check', sql`${table.kind} IN ('CREATE','REPLACE','DELETE')`),
    check(
      'server_file_operations_state_check',
      sql`${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','SUCCEEDED','FAILED','SKIPPED','CANCELLED','AMBIGUOUS')`,
    ),
    check(
      'server_file_operations_name_check',
      sql`${table.name} ~ '^[a-z0-9][a-z0-9_-]{0,62}\.(txt|json)$'`,
    ),
    check(
      'server_file_operations_epoch_check',
      sql`${table.epoch} >= 1 AND ${table.generation} >= 0`,
    ),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    outcome: auditOutcomeEnum('outcome').notNull(),
    requestId: text('request_id'),
    metadata: jsonb('metadata').$type<EventMetadata>().notNull(),
  },
  (table) => [
    index('audit_log_occurred_at_seq_idx').on(table.occurredAt, table.seq),
    index('audit_log_actor_idx').on(table.actorType, table.actorId, table.occurredAt),
    index('audit_log_target_idx').on(table.targetType, table.targetId, table.occurredAt),
    index('audit_log_request_id_idx').on(table.requestId),
    check('audit_log_metadata_object_check', sql`jsonb_typeof(${table.metadata}) = 'object'`),
  ],
);

export const systemEvents = pgTable(
  'system_events',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    type: text('type').notNull(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id'),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    requestId: text('request_id'),
    notificationXid: xid8('notification_xid').default(sql`pg_current_xact_id()`),
    payload: jsonb('payload').$type<EventMetadata>().notNull(),
  },
  (table) => [
    index('system_events_occurred_at_seq_idx').on(table.occurredAt, table.seq),
    index('system_events_type_occurred_at_idx').on(table.type, table.occurredAt),
    index('system_events_target_idx').on(table.targetType, table.targetId, table.occurredAt),
    index('system_events_notification_idx')
      .on(table.notificationXid, table.seq)
      .where(
        sql`${table.notificationXid} IS NOT NULL AND ${table.type} IN ('server.status.changed','server.backup.status.changed','server.backup.restore.status.changed','scheduler.run.finished','scheduler.run.changed','user.two_factor.changed','auth.session.revoked','user.role.changed')`,
      ),
    check('system_events_payload_object_check', sql`jsonb_typeof(${table.payload}) = 'object'`),
  ],
);

export const notificationControl = pgTable(
  'notification_control',
  {
    id: text('id').primaryKey(),
    epoch: integer('epoch').default(1).notNull(),
    activationXid: xid8('activation_xid'),
    sourceXid: xid8('source_xid'),
    sourceSeq: bigint('source_seq', { mode: 'number' }).default(0).notNull(),
    leaderOwner: text('leader_owner'),
    leaderGeneration: bigint('leader_generation', { mode: 'number' }).default(0).notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastPollAt: timestamp('last_poll_at', { withTimezone: true }),
    emailActivationXid: xid8('email_activation_xid'),
    emailActivationRevision: text('email_activation_revision'),
    webhookActivationXid: xid8('webhook_activation_xid'),
    webhookActivationRevision: text('webhook_activation_revision'),
    deliveryOwner: text('delivery_owner'),
    deliveryGeneration: bigint('delivery_generation', { mode: 'number' }).default(0).notNull(),
    deliveryLeaseExpiresAt: timestamp('delivery_lease_expires_at', { withTimezone: true }),
    deliveryStarts: integer('delivery_starts').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check(
      'notification_control_singleton_check',
      sql`${table.id} = 'singleton' AND ${table.epoch} >= 1 AND ${table.leaderGeneration} >= 0 AND ${table.sourceSeq} >= 0`,
    ),
    check(
      'notification_control_delivery_check',
      sql`${table.deliveryGeneration} >= 0 AND ${table.deliveryStarts} >= 0`,
    ),
  ],
);

export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    version: integer('version').default(1).notNull(),
    inAppEnabled: boolean('in_app_enabled').default(false).notNull(),
    emailEnabled: boolean('email_enabled').default(false).notNull(),
    webhookEnabled: boolean('webhook_enabled').default(false).notNull(),
    startXid: xid8('start_xid').default(sql`pg_current_xact_id()`).notNull(),
    emailStartXid: xid8('email_start_xid').default(sql`pg_current_xact_id()`).notNull(),
    webhookStartXid: xid8('webhook_start_xid').default(sql`pg_current_xact_id()`).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [check('notification_preferences_version_check', sql`${table.version} >= 1`)],
);

export const notificationRules = pgTable(
  'notification_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    topic: text('topic').notNull(),
    scopeKey: text('scope_key').notNull(),
    serverId: text('server_id').references(() => servers.id, { onDelete: 'cascade' }),
    inApp: boolean('in_app').default(false).notNull(),
    email: boolean('email').default(false).notNull(),
    webhook: boolean('webhook').default(false).notNull(),
    startXid: xid8('start_xid').default(sql`pg_current_xact_id()`).notNull(),
    emailStartXid: xid8('email_start_xid').default(sql`pg_current_xact_id()`).notNull(),
    webhookStartXid: xid8('webhook_start_xid').default(sql`pg_current_xact_id()`).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('notification_rules_user_topic_scope_unique').on(
      table.userId,
      table.topic,
      table.scopeKey,
    ),
    index('notification_rules_fanout_idx').on(table.topic, table.serverId, table.userId),
    check(
      'notification_rules_topic_check',
      sql`${table.topic} IN ('SERVER_LIFECYCLE','BACKUP_RESTORE','SCHEDULER_OUTCOMES','ACCOUNT_SECURITY')`,
    ),
    check(
      'notification_rules_scope_check',
      sql`(${table.topic} = 'ACCOUNT_SECURITY' AND ${table.serverId} IS NULL AND ${table.scopeKey} = 'self') OR (${table.topic} <> 'ACCOUNT_SECURITY' AND ${table.serverId} IS NOT NULL AND ${table.scopeKey} = 'server:' || ${table.serverId})`,
    ),
    check('notification_rules_email_in_app_check', sql`NOT ${table.email} OR ${table.inApp}`),
    check('notification_rules_webhook_in_app_check', sql`NOT ${table.webhook} OR ${table.inApp}`),
  ],
);

export const notificationInbox = pgTable(
  'notification_inbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    serverId: text('server_id').references(() => servers.id, { onDelete: 'cascade' }),
    sourceEventId: uuid('source_event_id').notNull(),
    topic: text('topic').notNull(),
    kind: text('kind').notNull(),
    outcome: text('outcome').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
    coalesceKey: text('coalesce_key'),
    coalesceUntil: timestamp('coalesce_until', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('notification_inbox_user_source_unique').on(table.userId, table.sourceEventId),
    uniqueIndex('notification_inbox_user_coalesce_unique')
      .on(table.userId, table.coalesceKey)
      .where(sql`${table.coalesceKey} IS NOT NULL`),
    index('notification_inbox_page_idx').on(table.userId, table.createdAt, table.id),
    index('notification_inbox_expiry_idx').on(table.expiresAt),
    check(
      'notification_inbox_topic_check',
      sql`${table.topic} IN ('SERVER_LIFECYCLE','BACKUP_RESTORE','SCHEDULER_OUTCOMES','ACCOUNT_SECURITY')`,
    ),
    check('notification_inbox_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
    check(
      'notification_inbox_coalesce_check',
      sql`(${table.coalesceKey} IS NULL) = (${table.coalesceUntil} IS NULL)`,
    ),
    check(
      'notification_inbox_server_topic_check',
      sql`(${table.topic} = 'ACCOUNT_SECURITY' AND ${table.serverId} IS NULL) OR (${table.topic} <> 'ACCOUNT_SECURITY' AND ${table.serverId} IS NOT NULL)`,
    ),
  ],
);

export const notificationDedupe = pgTable(
  'notification_dedupe',
  {
    dedupeKey: text('dedupe_key').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('notification_dedupe_expiry_idx').on(table.expiresAt)],
);

export const notificationEmailContacts = pgTable(
  'notification_email_contacts',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    emailRevision: integer('email_revision').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('notification_email_contacts_expiry_idx').on(table.expiresAt),
    check(
      'notification_email_contacts_revision_check',
      sql`${table.emailRevision} >= 1 AND ${table.expiresAt} > ${table.verifiedAt}`,
    ),
  ],
);

export const notificationEmailChallenges = pgTable(
  'notification_email_challenges',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    emailRevision: integer('email_revision').notNull(),
    codeDigest: text('code_digest'),
    digestCommittedAt: timestamp('digest_committed_at', { withTimezone: true }),
    failures: integer('failures').default(0).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('notification_email_challenges_live_unique')
      .on(table.userId)
      .where(sql`${table.closedAt} IS NULL`),
    index('notification_email_challenges_expiry_idx').on(table.expiresAt),
    check(
      'notification_email_challenges_state_check',
      sql`${table.emailRevision} >= 1 AND ${table.failures} >= 0 AND ${table.failures} <= 5 AND ${table.expiresAt} > ${table.createdAt} AND ((${table.codeDigest} IS NULL) = (${table.digestCommittedAt} IS NULL)) AND (${table.codeDigest} IS NULL OR ${table.codeDigest} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    channel: text('channel').notNull(),
    targetKind: text('target_kind').notNull(),
    inboxId: uuid('inbox_id').references(() => notificationInbox.id, { onDelete: 'set null' }),
    challengeId: uuid('challenge_id').references(() => notificationEmailChallenges.id, {
      onDelete: 'set null',
    }),
    configRevision: text('config_revision').notNull(),
    preferenceVersion: integer('preference_version').notNull(),
    contactRevision: integer('contact_revision').notNull(),
    state: text('state').notNull(),
    safeReason: text('safe_reason'),
    attemptCount: integer('attempt_count').default(0).notNull(),
    claimGeneration: bigint('claim_generation', { mode: 'number' }).default(0).notNull(),
    owner: text('owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }).defaultNow().notNull(),
    intentAt: timestamp('intent_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    uniqueIndex('notification_deliveries_inbox_channel_unique')
      .on(table.inboxId, table.channel)
      .where(sql`${table.inboxId} IS NOT NULL`),
    uniqueIndex('notification_deliveries_challenge_channel_unique')
      .on(table.challengeId, table.channel)
      .where(sql`${table.challengeId} IS NOT NULL`),
    index('notification_deliveries_ready_idx')
      .on(table.readyAt, table.id)
      .where(sql`${table.state} IN ('QUEUED','RETRY_WAIT')`),
    index('notification_deliveries_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.state} IN ('CLAIMED','INTENT')`),
    index('notification_deliveries_expiry_idx').on(table.expiresAt),
    check(
      'notification_deliveries_state_check',
      sql`${table.channel} IN ('email','webhook')
        AND ${table.targetKind} IN ('NOTIFICATION','VERIFICATION')
        AND (${table.channel} <> 'webhook' OR ${table.targetKind} = 'NOTIFICATION')
        AND ${table.state} IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT','DELIVERED','FAILED','SUPPRESSED','EXPIRED','UNKNOWN')
        AND ${table.preferenceVersion} >= 1
        AND ${table.contactRevision} >= 1
        AND ${table.attemptCount} >= 0 AND ${table.attemptCount} <= 3
        AND ${table.claimGeneration} >= 0
        AND ${table.expiresAt} > ${table.createdAt}
        AND ((${table.targetKind} = 'NOTIFICATION' AND ${table.challengeId} IS NULL) OR (${table.targetKind} = 'VERIFICATION' AND ${table.inboxId} IS NULL))
        AND ((${table.state} IN ('CLAIMED','INTENT')) = (${table.owner} IS NOT NULL))
        AND ((${table.state} IN ('CLAIMED','INTENT')) = (${table.leaseExpiresAt} IS NOT NULL))
        AND (${table.state} <> 'INTENT' OR ${table.intentAt} IS NOT NULL)
        AND (${table.finishedAt} IS NULL OR ${table.state} IN ('DELIVERED','FAILED','SUPPRESSED','EXPIRED','UNKNOWN'))`,
    ),
  ],
);

export const notificationRateBuckets = pgTable(
  'notification_rate_buckets',
  {
    bucketKey: text('bucket_key').primaryKey(),
    count: integer('count').default(0).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index('notification_rate_buckets_expiry_idx').on(table.expiresAt),
    check('notification_rate_buckets_count_check', sql`${table.count} >= 0`),
  ],
);

export const minecraftAccountLinks = pgTable(
  'minecraft_account_links',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    linkId: uuid('link_id').defaultRandom().notNull(),
    provider: text('provider').notNull(),
    javaUuid: uuid('java_uuid').notNull(),
    javaName: varchar('java_name', { length: 16 }).notNull(),
    linkedAt: timestamp('linked_at', { withTimezone: true }).defaultNow().notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    unique('minecraft_account_links_link_id_unique').on(table.linkId),
    uniqueIndex('minecraft_account_links_java_uuid_unique').on(table.javaUuid),
    check('minecraft_account_links_provider_check', sql`${table.provider} = 'microsoft_java'`),
    check(
      'minecraft_account_links_java_name_check',
      sql`${table.javaName} ~ '^[A-Za-z0-9_]{3,16}$'`,
    ),
    check('minecraft_account_links_time_check', sql`${table.verifiedAt} >= ${table.linkedAt}`),
  ],
);

export const minecraftLinkAttempts = pgTable(
  'minecraft_link_attempts',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    attemptId: uuid('attempt_id').defaultRandom().notNull(),
    refreshRowId: text('refresh_row_id')
      .notNull()
      .references(() => refreshTokens.id, { onDelete: 'cascade' }),
    bootEpoch: bigint('boot_epoch', { mode: 'bigint' }).notNull(),
    capturedLinkId: uuid('captured_link_id'),
    stateDigest: text('state_digest').notNull(),
    sealedVerifier: text('sealed_verifier'),
    state: text('state').notNull(),
    failureCode: text('failure_code'),
    stagedJavaUuid: uuid('staged_java_uuid'),
    stagedJavaName: varchar('staged_java_name', { length: 16 }),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    receiptDigest: text('receipt_digest'),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }).notNull(),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    unique('minecraft_link_attempts_attempt_id_unique').on(table.attemptId),
    uniqueIndex('minecraft_link_attempts_state_digest_unique').on(table.stateDigest),
    uniqueIndex('minecraft_link_attempts_receipt_digest_unique').on(table.receiptDigest),
    index('minecraft_link_attempts_refresh_row_idx').on(table.refreshRowId),
    index('minecraft_link_attempts_expiry_idx').on(table.expiresAt),
    index('minecraft_link_attempts_boot_epoch_idx').on(table.bootEpoch),
    check(
      'minecraft_link_attempts_state_check',
      sql`${table.state} IN ('AWAITING_PROVIDER','EXCHANGING','PROVED','FAILED')`,
    ),
    check(
      'minecraft_link_attempts_presence_check',
      sql`(${table.state} = 'AWAITING_PROVIDER' AND ${table.sealedVerifier} IS NOT NULL AND ${table.stagedJavaUuid} IS NULL AND ${table.stagedJavaName} IS NULL AND ${table.verifiedAt} IS NULL AND ${table.receiptDigest} IS NULL AND ${table.failureCode} IS NULL)
        OR (${table.state} = 'EXCHANGING' AND ${table.sealedVerifier} IS NULL AND ${table.stagedJavaUuid} IS NULL AND ${table.stagedJavaName} IS NULL AND ${table.verifiedAt} IS NULL AND ${table.receiptDigest} IS NULL AND ${table.failureCode} IS NULL)
        OR (${table.state} = 'PROVED' AND ${table.sealedVerifier} IS NULL AND ${table.stagedJavaUuid} IS NOT NULL AND ${table.stagedJavaName} IS NOT NULL AND ${table.verifiedAt} IS NOT NULL AND ${table.receiptDigest} IS NOT NULL AND ${table.failureCode} IS NULL)
        OR (${table.state} = 'FAILED' AND ${table.sealedVerifier} IS NULL AND ${table.stagedJavaUuid} IS NULL AND ${table.stagedJavaName} IS NULL AND ${table.verifiedAt} IS NULL AND ${table.failureCode} IS NOT NULL)`,
    ),
    check(
      'minecraft_link_attempts_digest_check',
      sql`${table.stateDigest} ~ '^[0-9a-f]{64}$' AND (${table.receiptDigest} IS NULL OR ${table.receiptDigest} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      'minecraft_link_attempts_verifier_size_check',
      sql`${table.sealedVerifier} IS NULL OR char_length(${table.sealedVerifier}) <= 4096`,
    ),
    check(
      'minecraft_link_attempts_java_name_check',
      sql`${table.stagedJavaName} IS NULL OR ${table.stagedJavaName} ~ '^[A-Za-z0-9_]{3,16}$'`,
    ),
    check(
      'minecraft_link_attempts_failure_code_check',
      sql`${table.failureCode} IS NULL OR ${table.failureCode} ~ '^[A-Z][A-Za-z0-9_]{0,63}$'`,
    ),
    check(
      'minecraft_link_attempts_expiry_check',
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.accessExpiresAt} > ${table.createdAt} AND ${table.refreshExpiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.accessExpiresAt} AND ${table.expiresAt} <= ${table.refreshExpiresAt}`,
    ),
  ],
);

export const minecraftLinkStepups = pgTable(
  'minecraft_link_stepups',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    nonceDigest: text('nonce_digest').notNull(),
    refreshRowId: text('refresh_row_id')
      .notNull()
      .references(() => refreshTokens.id, { onDelete: 'cascade' }),
    bootEpoch: bigint('boot_epoch', { mode: 'bigint' }).notNull(),
    action: text('action').notNull(),
    attemptId: uuid('attempt_id').references(() => minecraftLinkAttempts.attemptId, {
      onDelete: 'cascade',
    }),
    linkId: uuid('link_id').references(() => minecraftAccountLinks.linkId, {
      onDelete: 'cascade',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('minecraft_link_stepups_nonce_digest_unique').on(table.nonceDigest),
    index('minecraft_link_stepups_refresh_row_idx').on(table.refreshRowId),
    index('minecraft_link_stepups_expiry_idx').on(table.expiresAt),
    index('minecraft_link_stepups_boot_epoch_idx').on(table.bootEpoch),
    check('minecraft_link_stepups_action_check', sql`${table.action} IN ('confirm','unlink')`),
    check(
      'minecraft_link_stepups_target_check',
      sql`(${table.action} = 'confirm' AND ${table.attemptId} IS NOT NULL AND ${table.linkId} IS NULL)
        OR (${table.action} = 'unlink' AND ${table.linkId} IS NOT NULL AND ${table.attemptId} IS NULL)`,
    ),
    check(
      'minecraft_link_stepups_nonce_digest_check',
      sql`${table.nonceDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check('minecraft_link_stepups_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

// Phase 3 item 13: offline player UUID linking (self-asserted, server-local).
// `offline_uuid` is derived from the exact offline name and is not proof of
// account ownership; `ascii_fold_name` is a reservation guard only.
export const offlinePlayerLinks = pgTable(
  'offline_player_links',
  {
    linkId: uuid('link_id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    kind: text('kind').default('offline_self_asserted').notNull(),
    name: varchar('name', { length: 16 }).notNull(),
    asciiFoldName: text('ascii_fold_name')
      .notNull()
      .generatedAlwaysAs(
        sql`translate("name", 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') COLLATE "C"`,
      ),
    offlineUuid: uuid('offline_uuid').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('offline_player_links_server_user_unique').on(table.serverId, table.userId),
    unique('offline_player_links_server_uuid_unique').on(table.serverId, table.offlineUuid),
    unique('offline_player_links_server_folded_name_unique').on(
      table.serverId,
      table.asciiFoldName,
    ),
    index('offline_player_links_user_idx').on(table.userId, table.linkId),
    index('offline_player_links_server_idx').on(table.serverId),
    check('offline_player_links_kind_check', sql`${table.kind} = 'offline_self_asserted'`),
    check('offline_player_links_name_check', sql`${table.name} ~ '^[A-Za-z0-9_]{3,16}$'`),
    check(
      'offline_player_links_uuid_check',
      sql`${table.offlineUuid}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
  ],
);

export const offlinePlayerLinkIntents = pgTable(
  'offline_player_link_intents',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    intentId: uuid('intent_id').notNull().defaultRandom(),
    refreshRowId: text('refresh_row_id')
      .notNull()
      .references(() => refreshTokens.id, { onDelete: 'cascade' }),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    bootEpoch: bigint('boot_epoch', { mode: 'bigint' }).notNull(),
    action: text('action').notNull(),
    expectedLinkId: uuid('expected_link_id'),
    name: varchar('name', { length: 16 }),
    offlineUuid: uuid('offline_uuid'),
    stepUpKind: text('step_up_kind').notNull(),
    nonceDigest: text('nonce_digest'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('offline_player_link_intents_intent_id_unique').on(table.intentId),
    index('offline_player_link_intents_expiry_idx').on(table.expiresAt),
    index('offline_player_link_intents_boot_epoch_idx').on(table.bootEpoch),
    index('offline_player_link_intents_server_idx').on(table.serverId),
    index('offline_player_link_intents_refresh_row_idx').on(table.refreshRowId),
    check(
      'offline_player_link_intents_action_check',
      sql`${table.action} IN ('link','rename','unlink')`,
    ),
    check(
      'offline_player_link_intents_step_up_kind_check',
      sql`${table.stepUpKind} IN ('password','google')`,
    ),
    check(
      'offline_player_link_intents_shape_check',
      sql`((${table.action} = 'link' AND ${table.expectedLinkId} IS NULL AND ${table.name} IS NOT NULL AND ${table.offlineUuid} IS NOT NULL)
        OR (${table.action} = 'rename' AND ${table.expectedLinkId} IS NOT NULL AND ${table.name} IS NOT NULL AND ${table.offlineUuid} IS NOT NULL)
        OR (${table.action} = 'unlink' AND ${table.expectedLinkId} IS NOT NULL AND ${table.name} IS NULL AND ${table.offlineUuid} IS NULL))`,
    ),
    check(
      'offline_player_link_intents_name_check',
      sql`${table.name} IS NULL OR ${table.name} ~ '^[A-Za-z0-9_]{3,16}$'`,
    ),
    check(
      'offline_player_link_intents_uuid_check',
      sql`${table.offlineUuid} IS NULL OR ${table.offlineUuid}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'offline_player_link_intents_nonce_digest_check',
      sql`${table.nonceDigest} IS NULL OR ${table.nonceDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'offline_player_link_intents_nonce_shape_check',
      sql`(${table.stepUpKind} = 'google') = (${table.nonceDigest} IS NOT NULL)`,
    ),
    check('offline_player_link_intents_expiry_check', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

// Phase 3 item 14 Gate A: extension custody, enrollment, inventory and
// bounded operation history. Gate A installs schema, least-privilege grants
// and read/status seams only; no write path or default enrollment exists.
export const serverExtensionEnrollments = pgTable(
  'server_extension_enrollments',
  {
    serverId: text('server_id')
      .primaryKey()
      .references(() => servers.id, { onDelete: 'restrict' }),
    enrollmentId: uuid('enrollment_id').notNull(),
    profile: text('profile').notNull(),
    bindingGeneration: text('binding_generation').notNull(),
    recoveryHold: boolean('recovery_hold').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    unique('server_extension_enrollments_enrollment_id_unique').on(table.enrollmentId),
    check(
      'server_extension_enrollments_server_id_check',
      sql`${table.serverId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_enrollments_enrollment_id_check',
      sql`${table.enrollmentId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_enrollments_profile_check',
      sql`${table.profile} IN ('paper','fabric')`,
    ),
    check(
      'server_extension_enrollments_binding_generation_check',
      sql`${table.bindingGeneration} ~ '^[A-Za-z0-9._:-]{1,64}$'`,
    ),
  ],
);

export const serverExtensionSets = pgTable(
  'server_extension_sets',
  {
    serverId: text('server_id')
      .primaryKey()
      .references(() => serverExtensionEnrollments.serverId, { onDelete: 'restrict' }),
    revision: text('revision').notNull(),
    lastFinalizedAt: timestamp('last_finalized_at', { withTimezone: true }),
    verifiedBootGeneration: text('verified_boot_generation'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    check('server_extension_sets_revision_check', sql`${table.revision} ~ '^[0-9a-f]{64}$'`),
    check(
      'server_extension_sets_verified_boot_generation_check',
      sql`${table.verifiedBootGeneration} IS NULL OR ${table.verifiedBootGeneration} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const serverExtensions = pgTable(
  'server_extensions',
  {
    serverId: text('server_id')
      .notNull()
      .references(() => serverExtensionSets.serverId, { onDelete: 'restrict' }),
    packageId: uuid('package_id').notNull(),
    releaseId: uuid('release_id').notNull(),
    digest: text('digest').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    state: text('state').notNull(),
    liveLeaf: varchar('live_leaf', { length: 64 }).notNull(),
    predecessorReleaseId: uuid('predecessor_release_id'),
    predecessorEnabled: boolean('predecessor_enabled'),
    predecessorBackupId: uuid('predecessor_backup_id'),
    predecessorReceiptSha256: text('predecessor_receipt_sha256'),
    predecessorReceipt: jsonb('predecessor_receipt'),
    protectedUntilBoot: boolean('protected_until_boot').default(false).notNull(),
    lastOperationId: uuid('last_operation_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.serverId, table.packageId] }),
    unique('server_extensions_live_leaf_unique').on(table.serverId, table.liveLeaf),
    check(
      'server_extensions_package_id_check',
      sql`${table.packageId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extensions_release_id_check',
      sql`${table.releaseId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check('server_extensions_digest_check', sql`${table.digest} ~ '^[0-9a-f]{64}$'`),
    check(
      'server_extensions_size_check',
      sql`${table.sizeBytes} >= 0 AND ${table.sizeBytes} <= 33554432`,
    ),
    check('server_extensions_state_check', sql`${table.state} IN ('enabled','disabled','removed')`),
    check(
      'server_extensions_live_leaf_check',
      sql`${table.liveLeaf} = 'mp-' || ${table.packageId}::text || '.jar'`,
    ),
    check(
      'server_extensions_predecessor_check',
      sql`(${table.predecessorReleaseId} IS NULL AND ${table.predecessorEnabled} IS NULL AND ${table.predecessorBackupId} IS NULL AND ${table.predecessorReceiptSha256} IS NULL)
        OR (${table.predecessorReleaseId} IS NOT NULL AND ${table.predecessorEnabled} IS NOT NULL AND (${table.predecessorBackupId} IS NULL) = (${table.predecessorReceiptSha256} IS NULL))`,
    ),
    check(
      'server_extensions_predecessor_receipt_check',
      sql`${table.predecessorReceiptSha256} IS NULL OR ${table.predecessorReceiptSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extensions_predecessor_receipt_object_check',
      sql`${table.predecessorReceipt} IS NULL OR jsonb_typeof(${table.predecessorReceipt}) = 'object'`,
    ),
    check(
      'server_extensions_predecessor_receipt_size_check',
      sql`${table.predecessorReceipt} IS NULL OR octet_length(${table.predecessorReceipt}::text) <= 2048`,
    ),
    check(
      'server_extensions_removed_checkpoint_check',
      sql`${table.state} <> 'removed' OR ${table.predecessorReleaseId} IS NOT NULL`,
    ),
  ],
);

export const serverExtensionOperations = pgTable(
  'server_extension_operations',
  {
    id: uuid('id').primaryKey(),
    serverId: text('server_id').notNull(),
    enrollmentId: uuid('enrollment_id').notNull(),
    actorId: text('actor_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    action: text('action').notNull(),
    packageId: uuid('package_id'),
    releaseId: uuid('release_id'),
    backupId: uuid('backup_id'),
    state: text('state').notNull(),
    reason: text('reason'),
    requestId: text('request_id'),
    refreshRowId: text('refresh_row_id'),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
    intentHash: text('intent_hash').notNull(),
    catalogRevision: text('catalog_revision'),
    d8Receipt: jsonb('d8_receipt'),
    d8ReceiptSha256: text('d8_receipt_sha256'),
    targetContainerId: text('target_container_id'),
    workerSlotKey: text('worker_slot_key'),
    incarnation: text('incarnation'),
    attempts: integer('attempts').notNull().default(0),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    unique('server_extension_operations_idempotency_unique').on(
      table.actorId,
      table.serverId,
      table.idempotencyKey,
    ),
    uniqueIndex('server_extension_operations_active_target_unique')
      .on(table.serverId)
      .where(sql`${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`),
    uniqueIndex('server_extension_operations_active_actor_unique')
      .on(table.actorId)
      .where(sql`${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`),
    uniqueIndex('server_extension_operations_worker_slot_unique')
      .on(table.workerSlotKey)
      .where(
        sql`${table.workerSlotKey} IS NOT NULL AND ${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')`,
      ),
    index('server_extension_operations_terminal_finished_idx')
      .on(table.finishedAt, table.id)
      .where(
        sql`${table.state} IN ('SUCCEEDED','FAILED','RESOLVED') AND ${table.finishedAt} IS NOT NULL`,
      ),
    index('server_extension_operations_server_actor_created_idx').on(
      table.serverId,
      table.actorId,
      table.createdAt,
      table.id,
    ),
    index('server_extension_operations_created_idx').on(table.createdAt, table.id),
    index('server_extension_operations_state_idx').on(table.state),
    index('server_extension_operations_watchdog_idx')
      .on(table.deadlineAt, table.id)
      .where(
        sql`${table.deadlineAt} IS NOT NULL AND ${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING')`,
      ),
    check(
      'server_extension_operations_server_id_check',
      sql`${table.serverId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_enrollment_id_check',
      sql`${table.enrollmentId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_action_check',
      sql`${table.action} IN ('install','update','enable','disable','remove','rollback')`,
    ),
    check(
      'server_extension_operations_state_check',
      sql`${table.state} IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','SUCCEEDED','FAILED','AMBIGUOUS','RESOLVED')`,
    ),
    check(
      'server_extension_operations_package_id_check',
      sql`${table.packageId} IS NULL OR ${table.packageId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_release_id_check',
      sql`${table.releaseId} IS NULL OR ${table.releaseId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_backup_id_check',
      sql`${table.backupId} IS NULL OR ${table.backupId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_reason_check',
      sql`${table.reason} IS NULL OR ${table.reason} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'server_extension_operations_intent_hash_check',
      sql`${table.intentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extension_operations_refresh_row_check',
      sql`${table.refreshRowId} IS NULL OR ${table.refreshRowId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
    check(
      'server_extension_operations_catalog_revision_check',
      sql`${table.catalogRevision} IS NULL OR ${table.catalogRevision} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extension_operations_d8_receipt_object_check',
      sql`${table.d8Receipt} IS NULL OR jsonb_typeof(${table.d8Receipt}) = 'object'`,
    ),
    check(
      'server_extension_operations_d8_receipt_size_check',
      sql`${table.d8Receipt} IS NULL OR octet_length(${table.d8Receipt}::text) <= 2048`,
    ),
    check(
      'server_extension_operations_d8_receipt_pair_check',
      sql`(${table.d8Receipt} IS NULL) = (${table.d8ReceiptSha256} IS NULL)`,
    ),
    check(
      'server_extension_operations_d8_receipt_sha_check',
      sql`${table.d8ReceiptSha256} IS NULL OR ${table.d8ReceiptSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extension_operations_target_container_check',
      sql`${table.targetContainerId} IS NULL OR ${table.targetContainerId} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extension_operations_incarnation_check',
      sql`${table.incarnation} IS NULL OR ${table.incarnation} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'server_extension_operations_attempts_check',
      sql`${table.attempts} >= 0 AND ${table.attempts} <= 8`,
    ),
    check(
      'server_extension_operations_finished_check',
      sql`${table.finishedAt} IS NULL OR ${table.finishedAt} >= ${table.createdAt}`,
    ),
  ],
);

// --- Inferred types ---

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type RefreshToken = typeof refreshTokens.$inferSelect;
export type NewRefreshToken = typeof refreshTokens.$inferInsert;
export type OAuthChallenge = typeof oauthChallenges.$inferSelect;
export type NewOAuthChallenge = typeof oauthChallenges.$inferInsert;
export type Server = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;
export type ServerAccess = typeof serverAccess.$inferSelect;
export type NewServerAccess = typeof serverAccess.$inferInsert;
export type ModPermission = (typeof modPermissionEnum.enumValues)[number];
export type ModPermissionRow = typeof modPermissions.$inferSelect;
export type NewModPermission = typeof modPermissions.$inferInsert;
export type Role = (typeof roleEnum.enumValues)[number];
export type ServerProvider = (typeof serverProviderEnum.enumValues)[number];
export type ServerStatus = (typeof serverStatusEnum.enumValues)[number];
export type AccessType = (typeof accessTypeEnum.enumValues)[number];
export type ServerAccessStatus = (typeof serverAccessStatusEnum.enumValues)[number];
export type Difficulty = (typeof DifficultyEnum.enumValues)[number];
export type Gamemode = (typeof GamemodeEnum.enumValues)[number];
export type UserStatus = (typeof userStatusEnum.enumValues)[number];
export type ActorType = (typeof actorTypeEnum.enumValues)[number];
export type AuditOutcome = (typeof auditOutcomeEnum.enumValues)[number];
export type BackupStatus = (typeof backupStatusEnum.enumValues)[number];
export type ServerBackup = typeof serverBackups.$inferSelect;
export type NewServerBackup = typeof serverBackups.$inferInsert;
export type AuditLogEntry = typeof auditLog.$inferSelect;
export type NewAuditLogEntry = typeof auditLog.$inferInsert;
export type SystemEventRow = typeof systemEvents.$inferSelect;
export type NewSystemEventRow = typeof systemEvents.$inferInsert;
export type MinecraftAccountLink = typeof minecraftAccountLinks.$inferSelect;
export type NewMinecraftAccountLink = typeof minecraftAccountLinks.$inferInsert;
export type MinecraftLinkAttempt = typeof minecraftLinkAttempts.$inferSelect;
export type NewMinecraftLinkAttempt = typeof minecraftLinkAttempts.$inferInsert;
export type MinecraftLinkStepup = typeof minecraftLinkStepups.$inferSelect;
export type NewMinecraftLinkStepup = typeof minecraftLinkStepups.$inferInsert;
export type OfflinePlayerLink = typeof offlinePlayerLinks.$inferSelect;
export type NewOfflinePlayerLink = typeof offlinePlayerLinks.$inferInsert;
export type OfflinePlayerLinkIntent = typeof offlinePlayerLinkIntents.$inferSelect;
export type NewOfflinePlayerLinkIntent = typeof offlinePlayerLinkIntents.$inferInsert;
