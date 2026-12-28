import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { runProductionMigrations } from 'src/db/migrate';
import { assertSafeTestDatabase } from './test-database';

describe('Database migrations (PostgreSQL e2e)', () => {
  let adminSql: postgres.Sql;
  let testDatabaseUrl: string;
  let adminBaseUrl: string;
  let createdDatabaseNames: string[];
  let tempFolders: string[];
  let originalDatabaseUrl: string | undefined;

  const realMigrationsFolder = path.resolve(process.cwd(), 'drizzle');
  const sentinelDatabaseUrl = 'postgresql://unused:unused@127.0.0.1:1/ambient_sentinel';

  const makeDatabaseName = (label: string): string =>
    `minepanel_migration_${label}_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;

  const createBlankDatabase = async (label: string): Promise<string> => {
    const name = makeDatabaseName(label);
    const escaped = name.replace(/"/g, '""');
    await adminSql.unsafe(`CREATE DATABASE "${escaped}"`);
    createdDatabaseNames.push(name);
    return `${adminBaseUrl}/${name}`;
  };

  const withDatabaseConnection = async <T>(
    databaseUrl: string,
    fn: (sql: postgres.Sql) => Promise<T>,
  ): Promise<T> => {
    const sql = postgres(databaseUrl, { max: 1 });
    try {
      return await fn(sql);
    } finally {
      await sql.end();
    }
  };

  const journalRowCount = async (databaseUrl: string): Promise<number> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`SELECT count(*) AS count FROM drizzle.__drizzle_migrations`;
      return Number(rows[0].count);
    });

  const hasCreatingStatus = async (databaseUrl: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM pg_enum
        WHERE enumtypid = 'public.server_status'::regtype AND enumlabel = 'CREATING'
      `;
      return rows.length > 0;
    });

  const tableExists = async (databaseUrl: string, tableName: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ${tableName}
      `;
      return rows.length > 0;
    });

  const columnExists = async (
    databaseUrl: string,
    tableName: string,
    columnName: string,
  ): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${tableName}
          AND column_name = ${columnName}
      `;
      return rows.length > 0;
    });

  const hasModPermissionEnumValue = async (
    databaseUrl: string,
    enumLabel: string,
  ): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'mod_permission' AND t.typnamespace = 'public'::regnamespace
          AND e.enumlabel = ${enumLabel}
      `;
      return rows.length > 0;
    });

  const serversTableExists = async (databaseUrl: string): Promise<boolean> =>
    tableExists(databaseUrl, 'servers');

  const readJournal = async (): Promise<{ entries: Array<{ tag: string }> }> => {
    const raw = await fs.readFile(path.join(realMigrationsFolder, 'meta', '_journal.json'), 'utf8');
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    return JSON.parse(raw) as { entries: Array<{ tag: string }> };
  };

  const createTempMigrationsFolder = async (
    journalEntries: Array<{ tag: string }>,
    sqlFiles: Record<string, string>,
  ): Promise<string> => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-e2e-'));
    tempFolders.push(folder);

    await fs.mkdir(path.join(folder, 'meta'));
    await fs.writeFile(
      path.join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries: journalEntries }),
      'utf8',
    );

    for (const [name, content] of Object.entries(sqlFiles)) {
      await fs.writeFile(path.join(folder, name), content, 'utf8');
    }

    return folder;
  };

  const copyThreeMigrationFolder = async (): Promise<string> => {
    const journal = await readJournal();
    const entries = journal.entries.slice(0, 3);
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-e2e-upgrade-'));
    tempFolders.push(folder);

    await fs.mkdir(path.join(folder, 'meta'));
    await fs.writeFile(
      path.join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
      'utf8',
    );

    for (const entry of entries) {
      await fs.copyFile(
        path.join(realMigrationsFolder, `${entry.tag}.sql`),
        path.join(folder, `${entry.tag}.sql`),
      );
    }

    return folder;
  };

  const seedPrePhase15Server = async (databaseUrl: string): Promise<string> => {
    const serverId = crypto.randomUUID();
    await withDatabaseConnection(databaseUrl, async (sql) => {
      // explicit IDs are required; the repo uses crypto.randomUUID() as a
      // Drizzle runtime default, not a database default
      await sql`
        INSERT INTO servers (
          id, name, provider, version, port, status, max_players, difficulty,
          gamemode, pvp, memory_limit_mb, online_mode, view_distance, allow_flight,
          owner_id
        ) VALUES (
          ${serverId}, 'Legacy', 'PAPER', '1.21.1', 25565, 'STOPPED', 20, 'NORMAL',
          'SURVIVAL', true, 2048, true, 10, false,
          (SELECT id FROM users WHERE username = 'migration-admin' LIMIT 1)
        )
      `;
    });
    return serverId;
  };

  const seedMigrationAdmin = async (databaseUrl: string): Promise<void> => {
    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO users (
          id, email, username, password_hash, role, status
        ) VALUES (
          ${crypto.randomUUID()}, 'admin@example.com', 'migration-admin',
          'not-used', 'ADMIN', 'ACTIVE'
        )
      `;
    });
  };

  const readServerAccessType = async (
    databaseUrl: string,
    serverId: string,
  ): Promise<string | null> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`SELECT access_type FROM servers WHERE id = ${serverId}`;
      // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
      return (rows[0]?.access_type as string | undefined) ?? null;
    });

  const hasAccessTypeEnum = async (databaseUrl: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      // regtype casts throw on missing types; use the catalog directly so the
      // pre-0003 state can be asserted as false without erroring
      const rows = await sql`
        SELECT 1 FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'access_type' AND t.typnamespace = 'public'::regnamespace
          AND e.enumlabel = 'PRIVATE'
      `;
      return rows.length > 0;
    });

  const hasServerAccessCheck = async (databaseUrl: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM information_schema.table_constraints
        WHERE table_name = 'server_access'
          AND constraint_name = 'server_access_status_approved_at_total_check'
      `;
      return rows.length > 0;
    });

  const hasCheckConstraint = async (
    databaseUrl: string,
    tableName: string,
    constraintName: string,
  ): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM information_schema.table_constraints
        WHERE table_name = ${tableName}
          AND constraint_name = ${constraintName}
          AND constraint_type = 'CHECK'
      `;
      return rows.length > 0;
    });

  const hasIndex = async (databaseUrl: string, indexName: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`SELECT 1 FROM pg_indexes WHERE indexname = ${indexName}`;
      return rows.length > 0;
    });

  const hasModPermissionPartialUnique = async (databaseUrl: string): Promise<boolean> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`
        SELECT 1 FROM pg_indexes
        WHERE indexname = 'mod_permissions_user_permission_unique_idx'
      `;
      return rows.length > 0;
    });

  const countRefreshTokens = async (databaseUrl: string): Promise<number> =>
    withDatabaseConnection(databaseUrl, async (sql) => {
      const rows = await sql`SELECT count(*) AS count FROM refresh_tokens`;
      return Number(rows[0].count);
    });

  beforeAll(async () => {
    originalDatabaseUrl = process.env.DATABASE_URL;

    // Never mask a real ambient database: the suite must run with the sentinel
    // DATABASE_URL (or none). Fail loudly instead of silently proceeding.
    if (originalDatabaseUrl !== undefined && originalDatabaseUrl !== sentinelDatabaseUrl) {
      throw new Error(
        'Ambient DATABASE_URL is set to a non-sentinel value; run the migration e2e suite with the sentinel DATABASE_URL (or unset).',
      );
    }

    process.env.DATABASE_URL = sentinelDatabaseUrl;

    testDatabaseUrl = assertSafeTestDatabase();
    const base = new URL(testDatabaseUrl);
    adminBaseUrl = `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${base.port}`;

    adminSql = postgres(testDatabaseUrl, { max: 1 });
    await adminSql`SELECT 1`;

    createdDatabaseNames = [];
    tempFolders = [];
  });

  afterAll(async () => {
    // safe even when beforeAll failed (adminSql/arrays may be unset); the
    // ambient DATABASE_URL restore always runs, even if cleanup rejects
    try {
      if (adminSql !== undefined) {
        for (const name of createdDatabaseNames ?? []) {
          const escaped = name.replace(/"/g, '""');
          try {
            await adminSql.unsafe(`DROP DATABASE IF EXISTS "${escaped}" WITH (FORCE)`);
          } catch {
            // cleanup best-effort
          }
        }

        await adminSql.end();
      }

      for (const folder of tempFolders ?? []) {
        await fs.rm(folder, { recursive: true, force: true });
      }
    } finally {
      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
    }
  });

  it('applies the full migration chain to a fresh database', async () => {
    const databaseUrl = await createBlankDatabase('fresh');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await expect(journalRowCount(databaseUrl)).resolves.toBe(43);
    await expect(serversTableExists(databaseUrl)).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'audit_log')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_backups')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_restores')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'system_events')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'player_collection_state')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'player_observation_segments')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'player_events')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'player_telemetry_cleanup')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'player_sessions')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'scheduler_control')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'scheduler_definitions')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'scheduler_runs')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'scheduler_requests')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_file_enrollment')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_inbox')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'scheduler_runs')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_control')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_email_contacts')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_email_challenges')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_deliveries')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'notification_rate_buckets')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'minecraft_account_links')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'minecraft_link_attempts')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'minecraft_link_stepups')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'offline_player_links')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'offline_player_link_intents')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_extension_enrollments')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_extension_sets')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_extensions')).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_extension_operations')).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'server_extensions', 'server_extensions_live_leaf_check'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_state_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasIndex(databaseUrl, 'server_extension_operations_active_target_unique'),
    ).resolves.toBe(true);
    await expect(
      hasIndex(databaseUrl, 'server_extension_operations_worker_slot_unique'),
    ).resolves.toBe(true);
    await expect(
      hasIndex(databaseUrl, 'server_extension_operations_active_actor_unique'),
    ).resolves.toBe(true);
    await expect(
      hasIndex(databaseUrl, 'server_extension_operations_terminal_finished_idx'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_extension_operations', 'intent_hash'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_intent_hash_check',
      ),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_extension_operations', 'attempts'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_attempts_check',
      ),
    ).resolves.toBe(true);
    await expect(hasIndex(databaseUrl, 'server_extension_operations_watchdog_idx')).resolves.toBe(
      true,
    );
    await expect(
      columnExists(databaseUrl, 'server_extension_operations', 'd8_receipt'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_extension_operations', 'd8_receipt_sha256'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_d8_receipt_pair_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_d8_receipt_size_check',
      ),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_extension_operations', 'refresh_row_id'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extension_operations',
        'server_extension_operations_refresh_row_check',
      ),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_extensions', 'predecessor_receipt'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'server_extensions',
        'server_extensions_predecessor_receipt_object_check',
      ),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'offline_player_links', 'ascii_fold_name'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'offline_player_links', 'offline_player_links_uuid_check'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'offline_player_link_intents',
        'offline_player_link_intents_shape_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'offline_player_link_intents',
        'offline_player_link_intents_nonce_shape_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasIndex(databaseUrl, 'offline_player_links_server_folded_name_unique'),
    ).resolves.toBe(true);
    await expect(hasIndex(databaseUrl, 'offline_player_link_intents_expiry_idx')).resolves.toBe(
      true,
    );
    await expect(columnExists(databaseUrl, 'users', 'email_revision')).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_preferences', 'email_enabled'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_preferences', 'webhook_enabled'),
    ).resolves.toBe(true);
    await expect(columnExists(databaseUrl, 'notification_rules', 'webhook')).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_control', 'email_activation_xid'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_control', 'email_activation_revision'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_control', 'webhook_activation_xid'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'notification_control', 'webhook_activation_revision'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'notification_deliveries',
        'notification_deliveries_state_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'notification_email_challenges',
        'notification_email_challenges_state_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'notification_rules',
        'notification_rules_email_in_app_check',
      ),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(
        databaseUrl,
        'notification_rules',
        'notification_rules_webhook_in_app_check',
      ),
    ).resolves.toBe(true);
    await expect(tableExists(databaseUrl, 'server_file_operations')).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'player_collection_state', 'stats_coverage_since'),
    ).resolves.toBe(true);
    await expect(columnExists(databaseUrl, 'server_file_enrollment', 'helper_epoch')).resolves.toBe(
      true,
    );
    await expect(
      columnExists(databaseUrl, 'server_file_enrollment', 'workspace_device'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_file_enrollment', 'workspace_inode'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'server_file_operations', 'captured_run_id'),
    ).resolves.toBe(true);
    await expect(
      columnExists(databaseUrl, 'player_collection_state', 'retained_from'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'player_sessions', 'player_sessions_quality_check'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'player_sessions', 'player_sessions_time_check'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'player_sessions', 'player_sessions_name_check'),
    ).resolves.toBe(true);
    await expect(hasIndex(databaseUrl, 'player_sessions_ended_at_id_idx')).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'audit_log', 'audit_log_metadata_object_check'),
    ).resolves.toBe(true);
    await expect(
      hasCheckConstraint(databaseUrl, 'system_events', 'system_events_payload_object_check'),
    ).resolves.toBe(true);
    await expect(hasCreatingStatus(databaseUrl)).resolves.toBe(true);
    await expect(hasAccessTypeEnum(databaseUrl)).resolves.toBe(true);
    await expect(hasModPermissionEnumValue(databaseUrl, 'SERVER_LIFECYCLE')).resolves.toBe(true);
    await expect(hasModPermissionEnumValue(databaseUrl, 'SERVER_CONSOLE_EXECUTE')).resolves.toBe(
      true,
    );
    await expect(hasModPermissionEnumValue(databaseUrl, 'SERVER_CONSOLE_READ')).resolves.toBe(true);
  });

  it('enforces the extension operation attempts bound with a check constraint', async () => {
    const databaseUrl = await createBlankDatabase('extension_attempts');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      const insert = (attempts: number) => sql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action,
          package_id, release_id, state, reason, intent_hash, attempts
        ) VALUES (
          ${crypto.randomUUID()}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
          'install', ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'ADMITTED',
          NULL, ${'a'.repeat(64)}, ${attempts}
        )
      `;
      await expect(insert(9)).rejects.toMatchObject({ code: '23514' });
      await expect(insert(-1)).rejects.toMatchObject({ code: '23514' });
      await insert(0);
      await insert(8);
      await sql`DELETE FROM server_extension_operations`;
    });
  });

  it('enforces the extension D-8 receipt shape and pairing check constraints', async () => {
    const databaseUrl = await createBlankDatabase('extension_d8_receipt');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      const insert = (receipt: string | null, sha: string | null) => sql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action,
          package_id, release_id, state, intent_hash, d8_receipt, d8_receipt_sha256
        ) VALUES (
          ${crypto.randomUUID()}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
          'update', ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'ADMITTED',
          ${'a'.repeat(64)}, ${receipt}::text::jsonb, ${sha}
        )
      `;
      await expect(insert(null, 'b'.repeat(64))).rejects.toMatchObject({ code: '23514' });
      await expect(insert('{}', null)).rejects.toMatchObject({ code: '23514' });
      await expect(insert('[]', 'b'.repeat(64))).rejects.toMatchObject({ code: '23514' });
      await expect(insert('{}', 'not-a-sha')).rejects.toMatchObject({ code: '23514' });
      const oversized = JSON.stringify({ pad: 'x'.repeat(2048) });
      await expect(insert(oversized, 'b'.repeat(64))).rejects.toMatchObject({ code: '23514' });
      await insert('{"version":1}', 'b'.repeat(64));
      await sql`DELETE FROM server_extension_operations`;

      // The live refresh-row binding accepts a canonical UUID and refuses
      // anything else (the same row shape the effect recheck reads back).
      const insertRefresh = (value: string | null) => sql`
        INSERT INTO server_extension_operations (
          id, server_id, enrollment_id, actor_id, idempotency_key, action,
          package_id, release_id, state, intent_hash, refresh_row_id
        ) VALUES (
          ${crypto.randomUUID()}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
          'install', ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'ADMITTED',
          ${'a'.repeat(64)}, ${value}
        )
      `;
      await expect(insertRefresh('not-a-uuid')).rejects.toMatchObject({ code: '23514' });
      await expect(insertRefresh('A'.repeat(36))).rejects.toMatchObject({ code: '23514' });
      await insertRefresh(crypto.randomUUID());
      await sql`DELETE FROM server_extension_operations`;
      await expect(sql`
        UPDATE server_extension_sets
        SET revision = ${'c'.repeat(64)}
        WHERE false
      `).resolves.toBeDefined();
    });
  });

  it('enforces append-only audit_log and system_events at the database', async () => {
    const databaseUrl = await createBlankDatabase('append_only');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
        VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
      `;
      await sql`
        INSERT INTO system_events (id, type, actor_type, target_type, payload)
        VALUES (${crypto.randomUUID()}, 'server.status.changed', 'SYSTEM', 'server', '{}'::jsonb)
      `;

      await expect(sql`UPDATE audit_log SET action = 'tampered'`).rejects.toThrow(/append-only/u);
      await expect(sql`DELETE FROM audit_log`).rejects.toThrow(/append-only/u);
      await expect(sql`TRUNCATE audit_log`).rejects.toThrow(/append-only/u);
      await expect(sql`UPDATE system_events SET type = 'tampered'`).rejects.toThrow(/append-only/u);
      await expect(sql`DELETE FROM system_events`).rejects.toThrow(/append-only/u);
      await expect(sql`TRUNCATE system_events`).rejects.toThrow(/append-only/u);
    });
  });

  it('rejects non-object jsonb metadata and payload with check constraints', async () => {
    const databaseUrl = await createBlankDatabase('jsonb_object');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      await expect(
        sql`
          INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
          VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '[]'::jsonb)
        `,
      ).rejects.toThrow(/audit_log_metadata_object_check/u);
      await expect(
        sql`
          INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
          VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '"text"'::jsonb)
        `,
      ).rejects.toThrow(/audit_log_metadata_object_check/u);
      await expect(
        sql`
          INSERT INTO system_events (id, type, actor_type, target_type, payload)
          VALUES (${crypto.randomUUID()}, 'server.status.changed', 'SYSTEM', 'server', '[1]'::jsonb)
        `,
      ).rejects.toThrow(/system_events_payload_object_check/u);

      await sql`
        INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
        VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
      `;
      await sql`
        INSERT INTO system_events (id, type, actor_type, target_type, payload)
        VALUES (${crypto.randomUUID()}, 'server.status.changed', 'SYSTEM', 'server', '{}'::jsonb)
      `;
    });
  });

  it('enforces offline player link constraints, ASCII folding and reservation uniqueness', async () => {
    const databaseUrl = await createBlankDatabase('offline_links');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      const userId = crypto.randomUUID();
      const otherUserId = crypto.randomUUID();
      const serverId = crypto.randomUUID();
      await sql`
        INSERT INTO users (id, email, username) VALUES
          (${userId}, ${`${userId}@example.test`}, ${`u_${userId.slice(0, 8)}`}),
          (${otherUserId}, ${`${otherUserId}@example.test`}, ${`u_${otherUserId.slice(0, 8)}`})
      `;
      await sql`
        INSERT INTO servers (id, name, provider, version, port, owner_id)
        VALUES (${serverId}, 'offline-server', 'VANILLA', '1.21.1', 25591, ${userId})
      `;
      const [inserted] = await sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${userId}, ${serverId}, 'offline_self_asserted', 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid)
        RETURNING ascii_fold_name
      `;
      expect(inserted.ascii_fold_name).toBe('alice');

      // Case-equivalent name cannot be claimed twice on one server.
      await expect(sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${otherUserId}, ${serverId}, 'offline_self_asserted', 'ALICE',
                '81b5a0ee-ef3e-349d-9a7e-1a5138d5583b'::uuid)
      `).rejects.toThrow(/offline_player_links_server_folded_name_unique/u);
      // Second claim per (server, user) is rejected.
      await expect(sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${userId}, ${serverId}, 'offline_self_asserted', 'Bob',
                '8d9e4f4b-4a8a-3a9c-9f4b-1b0f4c4c5d1e'::uuid)
      `).rejects.toThrow(/offline_player_links_server_user_unique/u);
      // Non-v3 UUID, invalid name and invalid kind are rejected.
      await expect(sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${otherUserId}, ${serverId}, 'offline_self_asserted', 'Bob',
                '10920508-d5d8-1eed-93d2-92f193afe7d7'::uuid)
      `).rejects.toThrow(/offline_player_links_uuid_check/u);
      await expect(sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${otherUserId}, ${serverId}, 'offline_self_asserted', 'bob-bob',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid)
      `).rejects.toThrow(/offline_player_links_name_check/u);
      await expect(sql`
        INSERT INTO offline_player_links (user_id, server_id, kind, name, offline_uuid)
        VALUES (${otherUserId}, ${serverId}, 'verified', 'Bob',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid)
      `).rejects.toThrow(/offline_player_links_kind_check/u);

      const refreshId = crypto.randomUUID();
      await sql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${refreshId}, ${`hash-${refreshId}`}, ${userId}, now() + interval '7 days')
      `;
      // Shape check: unlink must not stage a name; link must not stage a link id.
      await expect(sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, expected_link_id, name, offline_uuid, step_up_kind, expires_at)
        VALUES (${userId}, ${refreshId}, ${serverId}, 1, 'unlink', ${crypto.randomUUID()}, 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid, 'password', now() + interval '2 minutes')
      `).rejects.toThrow(/offline_player_link_intents_shape_check/u);
      // Google intents require a nonce digest; password intents must not carry one.
      await expect(sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, name, offline_uuid, step_up_kind, expires_at)
        VALUES (${userId}, ${refreshId}, ${serverId}, 1, 'link', 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid, 'google', now() + interval '2 minutes')
      `).rejects.toThrow(/offline_player_link_intents_nonce_shape_check/u);
      await expect(sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, name, offline_uuid, step_up_kind, nonce_digest, expires_at)
        VALUES (${userId}, ${refreshId}, ${serverId}, 1, 'link', 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid, 'password', ${'a'.repeat(64)}, now() + interval '2 minutes')
      `).rejects.toThrow(/offline_player_link_intents_nonce_shape_check/u);
      await expect(sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, name, offline_uuid, step_up_kind, expires_at)
        VALUES (${userId}, ${refreshId}, ${serverId}, 1, 'link', 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid, 'password', now() - interval '1 second')
      `).rejects.toThrow(/offline_player_link_intents_expiry_check/u);

      await sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, name, offline_uuid, step_up_kind, expires_at)
        VALUES (${userId}, ${refreshId}, ${serverId}, 1, 'link', 'Alice',
                '10920508-d5d8-3eed-93d2-92f193afe7d7'::uuid, 'password', now() + interval '2 minutes')
      `;
      // The unlink intent keeps a non-null cascading server_id for parent deletion.
      const unlinkUserId = otherUserId;
      await sql`DELETE FROM offline_player_links WHERE user_id = ${unlinkUserId}`;
      const unlinkRefreshId = crypto.randomUUID();
      await sql`
        INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
        VALUES (${unlinkRefreshId}, ${`hash-${unlinkRefreshId}`}, ${unlinkUserId}, now() + interval '7 days')
      `;
      const [intent] = await sql`
        INSERT INTO offline_player_link_intents
          (user_id, refresh_row_id, server_id, boot_epoch, action, expected_link_id, step_up_kind, expires_at)
        VALUES (${unlinkUserId}, ${unlinkRefreshId}, ${serverId}, 1, 'unlink', ${crypto.randomUUID()},
                'password', now() + interval '2 minutes')
        RETURNING server_id
      `;
      expect(intent.server_id).toBe(serverId);
      await sql`DELETE FROM servers WHERE id = ${serverId}`;
      const remainingIntents =
        await sql`SELECT count(*)::int AS count FROM offline_player_link_intents`;
      expect(remainingIntents[0].count).toBe(0);
    });
  });

  it('is a no-op when rerun against an already migrated database', async () => {
    const databaseUrl = await createBlankDatabase('rerun');

    await runProductionMigrations(databaseUrl, realMigrationsFolder);
    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await expect(journalRowCount(databaseUrl)).resolves.toBe(43);
    await expect(hasCreatingStatus(databaseUrl)).resolves.toBe(true);
  });

  it('serializes concurrent migrations on a blank database', async () => {
    const databaseUrl = await createBlankDatabase('concurrent');

    await Promise.all([
      runProductionMigrations(databaseUrl, realMigrationsFolder),
      runProductionMigrations(databaseUrl, realMigrationsFolder),
    ]);

    await expect(journalRowCount(databaseUrl)).resolves.toBe(43);
    await expect(hasCreatingStatus(databaseUrl)).resolves.toBe(true);
  });

  it('applies only missing migrations on an upgraded database and defaults accessType to OPEN', async () => {
    const databaseUrl = await createBlankDatabase('upgrade');
    const threeMigrationFolder = await copyThreeMigrationFolder();

    await runProductionMigrations(databaseUrl, threeMigrationFolder);
    await expect(journalRowCount(databaseUrl)).resolves.toBe(3);
    await expect(hasCreatingStatus(databaseUrl)).resolves.toBe(true);
    await expect(hasAccessTypeEnum(databaseUrl)).resolves.toBe(false);

    await seedMigrationAdmin(databaseUrl);
    const serverId = await seedPrePhase15Server(databaseUrl);
    // the pre-0004 schema stores bcrypt hashes of raw tokens; seed one legacy
    // row so the upgrade demonstrably clears it (documented re-login)
    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO refresh_tokens (id, token, user_id, expires_at)
        VALUES (
          ${crypto.randomUUID()}, 'legacy-bcrypt-token-hash',
          (SELECT id FROM users WHERE username = 'migration-admin' LIMIT 1),
          now() + interval '7 days'
        )
      `;
    });
    await expect(countRefreshTokens(databaseUrl)).resolves.toBe(1);

    await runProductionMigrations(databaseUrl, realMigrationsFolder);
    await expect(journalRowCount(databaseUrl)).resolves.toBe(43);
    await expect(readServerAccessType(databaseUrl, serverId)).resolves.toBe('OPEN');
    await expect(hasAccessTypeEnum(databaseUrl)).resolves.toBe(true);
    await expect(hasServerAccessCheck(databaseUrl)).resolves.toBe(true);
    await expect(hasModPermissionPartialUnique(databaseUrl)).resolves.toBe(true);
    await expect(hasModPermissionEnumValue(databaseUrl, 'SERVER_CONSOLE_EXECUTE')).resolves.toBe(
      true,
    );
    await expect(hasModPermissionEnumValue(databaseUrl, 'SERVER_CONSOLE_READ')).resolves.toBe(true);
    // 0004 deletes every legacy row: the migrated database holds no sessions
    await expect(countRefreshTokens(databaseUrl)).resolves.toBe(0);
  });

  it('upgrades a pre-SMTP database additively and bumps user email_revision only on change', async () => {
    const databaseUrl = await createBlankDatabase('smtp_upgrade');
    const journal = await readJournal();
    const preSmtpEntries = journal.entries.filter(
      (entry) =>
        !entry.tag.startsWith('0033_') &&
        !entry.tag.startsWith('0034_') &&
        !entry.tag.startsWith('0035_') &&
        !entry.tag.startsWith('0036_') &&
        !entry.tag.startsWith('0037_') &&
        !entry.tag.startsWith('0038_') &&
        !entry.tag.startsWith('0039_') &&
        !entry.tag.startsWith('0040_') &&
        !entry.tag.startsWith('0041_') &&
        !entry.tag.startsWith('0042_'),
    );
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-e2e-smtp-'));
    tempFolders.push(folder);
    await fs.mkdir(path.join(folder, 'meta'));
    await fs.writeFile(
      path.join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries: preSmtpEntries }),
      'utf8',
    );
    for (const entry of preSmtpEntries) {
      await fs.copyFile(
        path.join(realMigrationsFolder, `${entry.tag}.sql`),
        path.join(folder, `${entry.tag}.sql`),
      );
    }
    await runProductionMigrations(databaseUrl, folder);

    const userId = crypto.randomUUID();
    const username = `smtp-legacy-${crypto.randomUUID().slice(0, 8)}`;
    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO users (id, email, username, role, status)
        VALUES (${userId}, 'legacy@example.com', ${username}, 'USER', 'ACTIVE')
      `;
      await sql`
        INSERT INTO notification_preferences (user_id, version, in_app_enabled)
        VALUES (${userId}, 3, true)
      `;
      await sql`
        INSERT INTO notification_rules (user_id, topic, scope_key, in_app)
        VALUES (${userId}, 'ACCOUNT_SECURITY', 'self', true)
      `;
    });

    await runProductionMigrations(databaseUrl, realMigrationsFolder);

    await withDatabaseConnection(databaseUrl, async (sql) => {
      const [user] = await sql<{ email: string; email_revision: number }[]>`
        SELECT email, email_revision FROM users WHERE id = ${userId}
      `;
      expect(user).toEqual({ email: 'legacy@example.com', email_revision: 1 });
      const [prefs] = await sql<{ version: number; email_enabled: boolean }[]>`
        SELECT version, email_enabled FROM notification_preferences WHERE user_id = ${userId}
      `;
      expect(prefs).toEqual({ version: 3, email_enabled: false });
      const [rule] = await sql<{ in_app: boolean; email: boolean }[]>`
        SELECT in_app, email FROM notification_rules
        WHERE user_id = ${userId} AND topic = 'ACCOUNT_SECURITY'
      `;
      expect(rule).toEqual({ in_app: true, email: false });
      const [control] = await sql<
        {
          email_activation_xid: string | null;
          email_activation_revision: string | null;
          delivery_generation: string;
          delivery_starts: number;
        }[]
      >`
        SELECT email_activation_xid::text, email_activation_revision,
               delivery_generation::text, delivery_starts
        FROM notification_control WHERE id = 'singleton'
      `;
      expect(control).toEqual({
        email_activation_xid: null,
        email_activation_revision: null,
        delivery_generation: '0',
        delivery_starts: 0,
      });

      await sql`UPDATE users SET email = 'changed@example.com' WHERE id = ${userId}`;
      const [changed] = await sql<{ email_revision: number }[]>`
        SELECT email_revision FROM users WHERE id = ${userId}
      `;
      expect(changed?.email_revision).toBe(2);
      await sql`UPDATE users SET email = 'changed@example.com' WHERE id = ${userId}`;
      await sql`UPDATE users SET username = ${`${username}-renamed`} WHERE id = ${userId}`;
      const [same] = await sql<{ email_revision: number }[]>`
        SELECT email_revision FROM users WHERE id = ${userId}
      `;
      expect(same?.email_revision).toBe(2);
      await sql`UPDATE users SET email = 'legacy@example.com' WHERE id = ${userId}`;
      const [reverted] = await sql<{ email_revision: number }[]>`
        SELECT email_revision FROM users WHERE id = ${userId}
      `;
      expect(reverted?.email_revision).toBe(3);

      await expect(sql`
        INSERT INTO notification_deliveries (
          channel, target_kind, config_revision, preference_version, contact_revision,
          state, expires_at
        ) VALUES (
          'email', 'NOTIFICATION', 'r1', 3, 3, 'BOGUS',
          clock_timestamp() + interval '1 hour'
        )
      `).rejects.toMatchObject({ code: '23514' });
      await expect(sql`
        INSERT INTO notification_email_challenges (user_id, email_revision, failures, expires_at)
        VALUES (${userId}, 3, 6, clock_timestamp() + interval '15 minutes')
      `).rejects.toMatchObject({ code: '23514' });
      await expect(sql`
        INSERT INTO notification_rules (user_id, topic, scope_key, in_app, email)
        VALUES (${userId}, 'SERVER_LIFECYCLE', 'server:00000000-0000-0000-0000-000000000000', false, true)
      `).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('upgrades a pre-webhook database additively with webhook defaults off and checks enforced', async () => {
    const databaseUrl = await createBlankDatabase('webhook_upgrade');
    const journal = await readJournal();
    const preWebhookEntries = journal.entries.filter(
      (entry) =>
        !entry.tag.startsWith('0034_') &&
        !entry.tag.startsWith('0035_') &&
        !entry.tag.startsWith('0036_') &&
        !entry.tag.startsWith('0037_') &&
        !entry.tag.startsWith('0038_') &&
        !entry.tag.startsWith('0039_') &&
        !entry.tag.startsWith('0040_') &&
        !entry.tag.startsWith('0041_') &&
        !entry.tag.startsWith('0042_'),
    );
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-e2e-webhook-'));
    tempFolders.push(folder);
    await fs.mkdir(path.join(folder, 'meta'));
    await fs.writeFile(
      path.join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'postgresql', entries: preWebhookEntries }),
      'utf8',
    );
    for (const entry of preWebhookEntries) {
      await fs.copyFile(
        path.join(realMigrationsFolder, `${entry.tag}.sql`),
        path.join(folder, `${entry.tag}.sql`),
      );
    }
    await runProductionMigrations(databaseUrl, folder);
    const userId = crypto.randomUUID();
    const username = `webhook-legacy-${crypto.randomUUID().slice(0, 8)}`;
    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO users (id, email, username, role, status)
        VALUES (${userId}, 'legacy-webhook@example.com', ${username}, 'USER', 'ACTIVE')
      `;
      await sql`
        INSERT INTO notification_preferences (user_id, version, in_app_enabled, email_enabled)
        VALUES (${userId}, 2, true, true)
      `;
      await sql`
        INSERT INTO notification_rules (user_id, topic, scope_key, in_app, email)
        VALUES (${userId}, 'ACCOUNT_SECURITY', 'self', true, true)
      `;
    });
    await runProductionMigrations(databaseUrl, realMigrationsFolder);
    await withDatabaseConnection(databaseUrl, async (sql) => {
      const [prefs] = await sql<{ webhook_enabled: boolean; email_enabled: boolean }[]>`
        SELECT webhook_enabled, email_enabled FROM notification_preferences WHERE user_id = ${userId}
      `;
      expect(prefs).toEqual({ webhook_enabled: false, email_enabled: true });
      const [rule] = await sql<{ webhook: boolean; email: boolean }[]>`
        SELECT webhook, email FROM notification_rules WHERE user_id = ${userId}
      `;
      expect(rule).toEqual({ webhook: false, email: true });
      const [control] = await sql<
        { webhook_activation_xid: string | null; webhook_activation_revision: string | null }[]
      >`
        SELECT webhook_activation_xid::text, webhook_activation_revision
        FROM notification_control WHERE id = 'singleton'
      `;
      expect(control).toEqual({ webhook_activation_xid: null, webhook_activation_revision: null });
      await sql`UPDATE notification_rules SET webhook = true WHERE user_id = ${userId}`;
      await expect(
        sql`UPDATE notification_rules SET in_app = false WHERE user_id = ${userId}`,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(sql`
        INSERT INTO notification_deliveries (
          channel, target_kind, config_revision, preference_version, contact_revision,
          state, expires_at
        ) VALUES (
          'webhook', 'VERIFICATION', 'w1', 3, 3, 'QUEUED',
          clock_timestamp() + interval '1 hour'
        )
      `).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('0005 fails loudly on username case-collisions instead of merging users (D-10)', async () => {
    const databaseUrl = await createBlankDatabase('collision');
    const threeMigrationFolder = await copyThreeMigrationFolder();

    await runProductionMigrations(databaseUrl, threeMigrationFolder);
    await seedMigrationAdmin(databaseUrl);
    // `Bob` and `bob` are distinct accounts under the case-sensitive pre-0005
    // schema; canonical lowercase would merge them, so the migration MUST stop.
    await withDatabaseConnection(databaseUrl, async (sql) => {
      await sql`
        INSERT INTO users (id, email, username, password_hash, role, status)
        VALUES
          (${crypto.randomUUID()}, 'bob@example.com', 'Bob', 'not-used', 'USER', 'ACTIVE'),
          (${crypto.randomUUID()}, 'bob2@example.com', 'bob', 'not-used', 'USER', 'ACTIVE')
      `;
    });

    // runProductionMigrations wraps any migration failure in a generic message
    // (same surface the corrupted-folder test asserts); the collision-specific
    // Postgres exception is logged, not rethrown. The invariant here is: the
    // chain FAILS, 0005 does not apply, and neither account is merged or lost.
    await expect(runProductionMigrations(databaseUrl, realMigrationsFolder)).rejects.toThrow(
      'Database migration failed',
    );
    // The migrator applies all pending migrations in one transaction, so the
    // 0005 failure rolled back 0003-0005: only the earlier three-migration run
    // (0000-0002) remains journaled, and no partial 0003-0005 state exists.
    await expect(journalRowCount(databaseUrl)).resolves.toBe(3);
    // Both accounts are untouched: no silent merge or data loss.
    const usernames = await withDatabaseConnection(databaseUrl, async (sql) => {
      const rows =
        await sql`SELECT username FROM users WHERE email IN ('bob@example.com', 'bob2@example.com')`;
      // SAFETY: username is a varchar column in the users schema; the seeded rows
      // were inserted with exact string literals, so their type is string.
      return rows.map((row) => row.username as string).sort();
    });
    expect(usernames).toEqual(['Bob', 'bob']);
  });

  it('rejects a corrupted migrations folder without writing partial journal rows', async () => {
    const databaseUrl = await createBlankDatabase('corrupted');
    const corruptedFolder = await createTempMigrationsFolder(
      [{ tag: '0000_corrupted_migration' }],
      { '0000_corrupted_migration.sql': 'THIS IS NOT VALID SQL;' },
    );

    await expect(runProductionMigrations(databaseUrl, corruptedFolder)).rejects.toThrow(
      'Database migration failed',
    );
    await expect(journalRowCount(databaseUrl)).resolves.toBe(0);
  });

  it('rejects a non-postgres URL before touching the database', async () => {
    await expect(
      runProductionMigrations(
        'mysql://user:password@localhost:5432/minepanel',
        realMigrationsFolder,
      ),
    ).rejects.toThrow('Invalid database URL');
  });
});
