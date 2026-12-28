import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { runProductionMigrations } from 'src/db/migrate';
import { applyRuntimeGrants, assertOwnership, provisionDatabaseRoles } from 'src/db/roles';
import { assertSafeTestDatabase } from './test-database';

interface RoleFlagsRow {
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolbypassrls: boolean;
  rolreplication: boolean;
  rolinherit: boolean;
}

interface MembershipCountRow {
  count: number;
}

interface PrivilegeRow {
  allowed: boolean;
}

interface InsertResultRow {
  seq: number;
}

interface JournalCountRow {
  count: number;
}

interface OwnerRow {
  owner: string;
}

interface TriggerTableRow {
  schema_name: string;
  relation_name: string;
}

interface DatabaseOwnerRow {
  owner: string;
}

const sentinelDatabaseUrl = 'postgresql://unused:unused@127.0.0.1:1/ambient_sentinel';
const realMigrationsFolder = path.resolve(process.cwd(), 'drizzle');

describe('Database role separation (PostgreSQL e2e)', () => {
  let adminSql: postgres.Sql;
  let mainAdminSql: postgres.Sql;
  let ownerSql: postgres.Sql;
  let appSql: postgres.Sql;
  let testDatabaseUrl: string;
  let adminBaseUrl: string;
  let host: string;
  let port: string;
  let protocol: string;
  let originalDatabaseUrl: string | undefined;

  let ownerRole: string;
  let appRole: string;
  let ownerUrl: string;
  let appUrl: string;
  let mainAdminUrl: string;
  let mainDatabaseName: string;
  let adminMainUrl: string;

  let createdDatabaseNames: string[];
  let createdRoles: string[];
  let suffix: string;

  const makeDatabaseName = (label: string): string =>
    `minepanel_roles_${label}_${Date.now()}_${suffix}`;

  const makeRoleUrl = (role: string, password: string, database: string): string =>
    `${protocol}//${role}:${encodeURIComponent(password)}@${host}:${port}/${database}`;

  const createBlankDatabase = async (
    label: string,
  ): Promise<{ name: string; adminUrl: string; superUrl: string }> => {
    const name = makeDatabaseName(label);
    await adminSql.unsafe(`CREATE DATABASE "${name}"`);
    createdDatabaseNames.push(name);
    return {
      name,
      adminUrl: `${adminBaseUrl}/${name}`,
      superUrl: `${adminBaseUrl}/${name}`,
    };
  };

  const withConnection = async <T>(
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

  const roleFlags = async (role: string): Promise<RoleFlagsRow | undefined> =>
    withConnection(mainAdminUrl, async (sql) => {
      const rows = await sql<RoleFlagsRow[]>`
        SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication, rolinherit
          FROM pg_roles WHERE rolname = ${role}
      `;
      return rows[0];
    });

  const membershipCount = async (role: string): Promise<number> =>
    withConnection(mainAdminUrl, async (sql) => {
      const rows = await sql<MembershipCountRow[]>`
        SELECT count(*)::int AS count
          FROM pg_auth_members am
          JOIN pg_roles r ON r.oid = am.member
         WHERE r.rolname = ${role}
      `;
      return rows[0]?.count ?? -1;
    });

  const hasTablePrivilege = async (
    sql: postgres.Sql,
    role: string,
    qualifiedTable: string,
    privilege: string,
  ): Promise<boolean> => {
    const rows = await sql<PrivilegeRow[]>`
      SELECT has_table_privilege(${role}, ${qualifiedTable}, ${privilege}) AS allowed
    `;
    return rows[0]?.allowed === true;
  };

  const readDatabaseOwner = async (databaseUrl: string): Promise<string> =>
    withConnection(databaseUrl, async (sql) => {
      const rows = await sql<DatabaseOwnerRow[]>`
        SELECT pg_get_userbyid(datdba) AS owner
          FROM pg_database WHERE datname = current_database()
      `;
      return rows[0]?.owner ?? '';
    });

  const readRelationOwner = async (
    databaseUrl: string,
    schemaName: string,
    relationName: string,
  ): Promise<string> =>
    withConnection(databaseUrl, async (sql) => {
      const rows = await sql<OwnerRow[]>`
        SELECT r.rolname AS owner
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_roles r ON r.oid = c.relowner
         WHERE n.nspname = ${schemaName} AND c.relname = ${relationName}
      `;
      return rows[0]?.owner ?? '';
    });

  const readTypeOwner = async (
    databaseUrl: string,
    schemaName: string,
    typeName: string,
  ): Promise<string> =>
    withConnection(databaseUrl, async (sql) => {
      const rows = await sql<OwnerRow[]>`
        SELECT r.rolname AS owner
          FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          JOIN pg_roles r ON r.oid = t.typowner
         WHERE n.nspname = ${schemaName} AND t.typname = ${typeName}
      `;
      return rows[0]?.owner ?? '';
    });

  const readFunctionOwner = async (
    databaseUrl: string,
    schemaName: string,
    functionName: string,
  ): Promise<string> =>
    withConnection(databaseUrl, async (sql) => {
      const rows = await sql<OwnerRow[]>`
        SELECT r.rolname AS owner
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_roles r ON r.oid = p.proowner
         WHERE n.nspname = ${schemaName} AND p.proname = ${functionName}
      `;
      return rows[0]?.owner ?? '';
    });

  const journalCount = async (databaseUrl: string): Promise<number> =>
    withConnection(databaseUrl, async (sql) => {
      const rows = await sql<JournalCountRow[]>`
        SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations
      `;
      return rows[0]?.count ?? -1;
    });

  beforeAll(async () => {
    originalDatabaseUrl = process.env.DATABASE_URL;
    if (originalDatabaseUrl !== undefined && originalDatabaseUrl !== sentinelDatabaseUrl) {
      throw new Error(
        'Ambient DATABASE_URL is set to a non-sentinel value; run the role e2e suite with the sentinel DATABASE_URL (or unset).',
      );
    }
    process.env.DATABASE_URL = sentinelDatabaseUrl;

    testDatabaseUrl = assertSafeTestDatabase();
    const parsed = new URL(testDatabaseUrl);
    host = parsed.hostname;
    port = parsed.port.length > 0 ? parsed.port : '5432';
    protocol = parsed.protocol;
    adminBaseUrl = `${parsed.protocol}//${parsed.username}:${parsed.password}@${host}:${port}`;

    adminSql = postgres(testDatabaseUrl, { max: 1 });
    await adminSql`SELECT 1`;
    createdDatabaseNames = [];
    createdRoles = [];

    suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    ownerRole = `minepanel_owner_e2e_${suffix}`;
    appRole = `minepanel_app_e2e_${suffix}`;
    createdRoles.push(ownerRole, appRole);

    const created = await createBlankDatabase('main');
    mainDatabaseName = created.name;
    mainAdminUrl = created.adminUrl;
    adminMainUrl = created.adminUrl;
    ownerUrl = makeRoleUrl(ownerRole, `owner_pass_${suffix}`, mainDatabaseName);
    appUrl = makeRoleUrl(appRole, `app_pass_${suffix}`, mainDatabaseName);

    await provisionDatabaseRoles({ adminUrl: adminMainUrl, ownerUrl, appUrl });
    await runProductionMigrations(ownerUrl, realMigrationsFolder);
    await applyRuntimeGrants(ownerUrl, { appRole });

    mainAdminSql = postgres(mainAdminUrl, { max: 1 });
    ownerSql = postgres(ownerUrl, { max: 1 });
    appSql = postgres(appUrl, { max: 1 });
    await mainAdminSql`SELECT 1`;
    await ownerSql`SELECT 1`;
    await appSql`SELECT 1`;
  });

  afterAll(async () => {
    try {
      for (const connection of [ownerSql, appSql, mainAdminSql]) {
        if (connection !== undefined) {
          try {
            await connection.end();
          } catch {
            // cleanup best-effort
          }
        }
      }
      if (adminSql !== undefined) {
        for (const name of createdDatabaseNames) {
          try {
            await adminSql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
          } catch {
            // cleanup best-effort
          }
        }
        for (const role of createdRoles) {
          try {
            await adminSql.unsafe(`DROP OWNED BY "${role}"`);
          } catch {
            // cleanup best-effort
          }
          try {
            await adminSql.unsafe(`DROP ROLE IF EXISTS "${role}"`);
          } catch {
            // cleanup best-effort
          }
        }
        try {
          await adminSql.end();
        } catch {
          // cleanup best-effort
        }
      }
    } finally {
      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
    }
  });

  it('provisions non-superuser, non-inheriting roles with clean memberships', async () => {
    for (const role of [ownerRole, appRole]) {
      const flags = await roleFlags(role);
      expect(flags).toEqual({
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        rolreplication: false,
        rolinherit: false,
      });
    }
    await expect(membershipCount(appRole)).resolves.toBe(0);
    await expect(membershipCount(ownerRole)).resolves.toBe(0);
  });

  it('lets the app role append audit rows and use DML on runtime tables', async () => {
    const inserted = await appSql<InsertResultRow[]>`
      INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
      VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
      RETURNING seq
    `;
    const insertedSeq = Number(inserted[0]?.seq);
    expect(Number.isInteger(insertedSeq)).toBe(true);
    expect(insertedSeq).toBeGreaterThan(0);
    const selected = await appSql`SELECT seq FROM audit_log WHERE seq = ${insertedSeq}`;
    expect(selected.length).toBe(1);

    const runtimeTables = [
      ['users', 'INSERT'],
      ['users', 'UPDATE'],
      ['users', 'DELETE'],
      ['users', 'SELECT'],
      ['servers', 'INSERT'],
      ['servers', 'UPDATE'],
      ['servers', 'DELETE'],
      ['servers', 'SELECT'],
      ['server_access', 'INSERT'],
      ['server_access', 'UPDATE'],
      ['server_access', 'DELETE'],
      ['server_access', 'SELECT'],
      ['refresh_tokens', 'INSERT'],
      ['refresh_tokens', 'UPDATE'],
      ['refresh_tokens', 'DELETE'],
      ['refresh_tokens', 'SELECT'],
      ['setup_state', 'INSERT'],
      ['setup_state', 'UPDATE'],
      ['setup_state', 'DELETE'],
      ['setup_state', 'SELECT'],
      ['oauth_challenges', 'INSERT'],
      ['oauth_challenges', 'UPDATE'],
      ['oauth_challenges', 'DELETE'],
      ['oauth_challenges', 'SELECT'],
      ['mod_permissions', 'INSERT'],
      ['mod_permissions', 'UPDATE'],
      ['mod_permissions', 'DELETE'],
      ['mod_permissions', 'SELECT'],
    ];
    for (const [tableName, privilege] of runtimeTables) {
      await expect(
        hasTablePrivilege(appSql, appRole, `public.${tableName}`, privilege),
      ).resolves.toBe(true);
    }
  });

  it('grants notification SMTP tables and applies the email revision trigger for the app role', async () => {
    for (const table of [
      'notification_control',
      'notification_email_contacts',
      'notification_email_challenges',
      'notification_deliveries',
      'notification_rate_buckets',
    ]) {
      const verbs =
        table === 'notification_control'
          ? ['SELECT', 'INSERT', 'UPDATE']
          : ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
      for (const privilege of verbs) {
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, privilege),
        ).resolves.toBe(true);
      }
      await expect(hasTablePrivilege(appSql, appRole, `public.${table}`, 'TRUNCATE')).resolves.toBe(
        false,
      );
    }
    const fn = await ownerSql<{ allowed: boolean }[]>`
      SELECT has_function_privilege(
        ${appRole}, 'public.minepanel_users_email_revision_bump()', 'EXECUTE'
      ) AS allowed
    `;
    expect(fn[0]?.allowed).toBe(true);
    const userId = crypto.randomUUID();
    const suffixLocal = crypto.randomUUID().slice(0, 8);
    await appSql`
      INSERT INTO users (id, email, username, role, status)
      VALUES (${userId}, ${`roles-${suffixLocal}@example.com`}, ${`roles-${suffixLocal}`}, 'USER', 'ACTIVE')
    `;
    await appSql`UPDATE users SET email = ${`roles2-${suffixLocal}@example.com`} WHERE id = ${userId}`;
    const bumped = await appSql<{ email_revision: number }[]>`
      SELECT email_revision FROM users WHERE id = ${userId}
    `;
    expect(bumped[0]?.email_revision).toBe(2);
    await appSql`DELETE FROM users WHERE id = ${userId}`;
  });

  it('grants offline player link tables SELECT/INSERT/DELETE only for the app role', async () => {
    for (const table of ['offline_player_links', 'offline_player_link_intents']) {
      for (const privilege of ['SELECT', 'INSERT', 'DELETE']) {
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, privilege),
        ).resolves.toBe(true);
      }
      for (const privilege of ['UPDATE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, privilege),
        ).resolves.toBe(false);
      }
    }
  });

  it('grants extension tables least privilege only for the app role', async () => {
    await expect(
      hasTablePrivilege(appSql, appRole, 'public.server_extension_enrollments', 'SELECT'),
    ).resolves.toBe(true);
    for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.server_extension_enrollments', privilege),
      ).resolves.toBe(false);
    }
    for (const table of ['server_extension_sets', 'server_extensions']) {
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE']) {
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, privilege),
        ).resolves.toBe(true);
      }
      for (const privilege of ['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, privilege),
        ).resolves.toBe(false);
      }
    }
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.server_extension_operations', privilege),
      ).resolves.toBe(true);
    }
    for (const privilege of ['TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.server_extension_operations', privilege),
      ).resolves.toBe(false);
    }
  });

  it('denies UPDATE, DELETE and TRUNCATE on append-only tables at privilege level', async () => {
    const denied = { code: '42501', message: expect.stringMatching(/permission denied/u) };
    await expect(appSql`UPDATE audit_log SET action = 'x'`).rejects.toMatchObject(denied);
    await expect(appSql`DELETE FROM audit_log`).rejects.toMatchObject(denied);
    await expect(appSql`TRUNCATE audit_log`).rejects.toMatchObject(denied);
    await expect(appSql`UPDATE system_events SET type = 'x'`).rejects.toMatchObject(denied);
    await expect(appSql`DELETE FROM system_events`).rejects.toMatchObject(denied);
    await expect(appSql`TRUNCATE system_events`).rejects.toMatchObject(denied);
  });

  it('keeps the app blocked with 42501 even when the owner disables append-only triggers', async () => {
    const auditId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    await appSql`
      INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
      VALUES (${auditId}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
    `;
    await appSql`
      INSERT INTO system_events (id, type, actor_type, target_type, payload)
      VALUES (${eventId}, 'server.status.changed', 'SYSTEM', 'server', '{}'::jsonb)
    `;

    await ownerSql.unsafe('ALTER TABLE audit_log DISABLE TRIGGER ALL');
    await ownerSql.unsafe('ALTER TABLE system_events DISABLE TRIGGER ALL');
    try {
      const denied = { code: '42501', message: expect.stringMatching(/permission denied/u) };
      await expect(
        appSql`UPDATE audit_log SET action = 'x' WHERE id = ${auditId}`,
      ).rejects.toMatchObject(denied);
      await expect(appSql`DELETE FROM audit_log WHERE id = ${auditId}`).rejects.toMatchObject(
        denied,
      );
      await expect(
        appSql`UPDATE system_events SET type = 'x' WHERE id = ${eventId}`,
      ).rejects.toMatchObject(denied);
      await expect(appSql`DELETE FROM system_events WHERE id = ${eventId}`).rejects.toMatchObject(
        denied,
      );

      const updated = await ownerSql<{ action: string }[]>`
        UPDATE audit_log SET action = 'server.delete' WHERE id = ${auditId}
        RETURNING action
      `;
      expect(updated[0]?.action).toBe('server.delete');
    } finally {
      await ownerSql.unsafe('ALTER TABLE audit_log ENABLE TRIGGER ALL');
      await ownerSql.unsafe('ALTER TABLE system_events ENABLE TRIGGER ALL');
    }

    await expect(
      ownerSql`UPDATE audit_log SET action = 'server.create' WHERE id = ${auditId}`,
    ).rejects.toThrow(/append-only/u);
  });

  it('prevents app-role privilege escalation attempts', async () => {
    await expect(appSql`ALTER TABLE audit_log DISABLE TRIGGER ALL`).rejects.toThrow(
      /must be owner|permission denied/u,
    );
    await expect(appSql`CREATE TABLE public.evil (i int)`).rejects.toThrow(
      /permission denied for schema public/u,
    );
    await expect(appSql`SET session_replication_role = replica`).rejects.toThrow(
      /permission denied|must be superuser/u,
    );
    await expect(appSql`SELECT * FROM drizzle.__drizzle_migrations`).rejects.toThrow(
      /permission denied for schema drizzle/u,
    );
  });

  it('revokes append-only write privileges for every table guarded by the trigger', async () => {
    const rows = await ownerSql<TriggerTableRow[]>`
      SELECT DISTINCT n.nspname AS schema_name, c.relname AS relation_name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal
         AND p.proname = 'minepanel_append_only_guard'
         AND n.nspname = 'public'
    `;
    const names = rows.map((row) => row.relation_name);
    expect(names).toEqual(expect.arrayContaining(['audit_log', 'system_events']));
    for (const row of rows) {
      const qualified = `public.${row.relation_name}`;
      await expect(hasTablePrivilege(appSql, appRole, qualified, 'UPDATE')).resolves.toBe(false);
      await expect(hasTablePrivilege(appSql, appRole, qualified, 'DELETE')).resolves.toBe(false);
      await expect(hasTablePrivilege(appSql, appRole, qualified, 'TRUNCATE')).resolves.toBe(false);
      await expect(hasTablePrivilege(appSql, appRole, qualified, 'INSERT')).resolves.toBe(true);
      await expect(hasTablePrivilege(appSql, appRole, qualified, 'SELECT')).resolves.toBe(true);
    }
  });

  it('applies default privileges to future tables and sequences created by the owner', async () => {
    const probe = `dp_probe_${suffix}`;
    await ownerSql.unsafe(`CREATE TABLE public."${probe}" (id bigserial PRIMARY KEY, note text)`);
    try {
      const inserted = await appSql.unsafe<{ id: number }[]>(
        `INSERT INTO public."${probe}" (note) VALUES ('probe') RETURNING id`,
      );
      expect(Number(inserted[0]?.id)).toBeGreaterThan(0);
      const selected = await appSql.unsafe<{ note: string }[]>(
        `SELECT note FROM public."${probe}" WHERE id = ${inserted[0]?.id}`,
      );
      expect(selected[0]?.note).toBe('probe');
      await appSql.unsafe(
        `UPDATE public."${probe}" SET note = 'updated' WHERE id = ${inserted[0]?.id}`,
      );
      await appSql.unsafe(`DELETE FROM public."${probe}" WHERE id = ${inserted[0]?.id}`);
    } finally {
      await ownerSql.unsafe(`DROP TABLE IF EXISTS public."${probe}"`);
    }
  });

  it('grants mutable collector state and keeps event rows append-only', async () => {
    await withConnection(appUrl, async (appSql) => {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_collector_lease', 'UPDATE'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_observation_segments', 'UPDATE'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_events', 'UPDATE'),
      ).resolves.toBe(false);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_events', 'TRUNCATE'),
      ).resolves.toBe(false);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_telemetry_cleanup', 'SELECT'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_telemetry_cleanup', 'INSERT'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_telemetry_cleanup', 'UPDATE'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_telemetry_cleanup', 'DELETE'),
      ).resolves.toBe(false);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_telemetry_cleanup', 'TRUNCATE'),
      ).resolves.toBe(false);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_sessions', 'SELECT'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_sessions', 'INSERT'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_sessions', 'UPDATE'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_sessions', 'DELETE'),
      ).resolves.toBe(true);
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_sessions', 'TRUNCATE'),
      ).resolves.toBe(false);
      for (const table of [
        'scheduler_control',
        'scheduler_definitions',
        'scheduler_runs',
        'scheduler_requests',
        'server_file_enrollment',
        'server_file_operations',
      ]) {
        await expect(hasTablePrivilege(appSql, appRole, `public.${table}`, 'SELECT')).resolves.toBe(
          true,
        );
        await expect(
          hasTablePrivilege(appSql, appRole, `public.${table}`, 'TRUNCATE'),
        ).resolves.toBe(false);
      }
    });
  });

  it('applies grants before 0013 without failing on the absent telemetry table', async () => {
    const created = await createBlankDatabase('pre0013');
    const preOwnerRole = `minepanel_owner_pre_${suffix}`;
    const preAppRole = `minepanel_app_pre_${suffix}`;
    createdRoles.push(preOwnerRole, preAppRole);
    const preOwnerUrl = makeRoleUrl(preOwnerRole, `owner_pre_${suffix}`, created.name);
    const preAppUrl = makeRoleUrl(preAppRole, `app_pre_${suffix}`, created.name);
    const sourceFolder = path.resolve(process.cwd(), 'drizzle');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'minepanel-pre0013-'));
    // SAFETY: this reads the repository migration journal fixture; the test only
    // removes the known 0013 entry and passes the trimmed folder to the migrator.
    const journal = JSON.parse(
      await fs.readFile(path.join(sourceFolder, 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries: Array<{ tag: string }>;
    };
    journal.entries = journal.entries.filter(
      (entry) =>
        entry.tag !== '0013_sticky_whizzer' &&
        entry.tag !== '0014_player_telemetry_collector' &&
        entry.tag !== '0015_player_telemetry_session_fence' &&
        entry.tag !== '0016_player_telemetry_cleanup' &&
        entry.tag !== '0017_player_sessions' &&
        entry.tag !== '0018_player_sessions_constraints' &&
        entry.tag !== '0019_scheduler_foundation' &&
        entry.tag !== '0020_scheduler_historical_refs' &&
        entry.tag !== '0021_file_writes_boundary' &&
        entry.tag !== '0022_file_writes_constraints' &&
        entry.tag !== '0023_notifications_inbox' &&
        entry.tag !== '0024_notifications_hardening' &&
        entry.tag !== '0025_scheduled_backup_foundation' &&
        entry.tag !== '0026_scheduler_ambiguity_slot' &&
        entry.tag !== '0027_scheduler_backup_unique' &&
        entry.tag !== '0028_files_enrollment_proof' &&
        entry.tag !== '0029_files_actor_rate_index' &&
        entry.tag !== '0030_files_operation_run_id' &&
        entry.tag !== '0031_scheduler_timezone_iana' &&
        entry.tag !== '0033_notifications_smtp' &&
        entry.tag !== '0034_notifications_webhook' &&
        entry.tag !== '0035_famous_speed_demon' &&
        entry.tag !== '0036_cuddly_red_shift' &&
        entry.tag !== '0037_extensions_gate_a' &&
        entry.tag !== '0038_extensions_gate_b_operations' &&
        entry.tag !== '0039_even_speedball' &&
        entry.tag !== '0040_whole_calypso' &&
        entry.tag !== '0041_sticky_toxin' &&
        entry.tag !== '0042_concerned_wilson_fisk',
    );
    await fs.mkdir(path.join(folder, 'meta'), { recursive: true });
    await fs.writeFile(path.join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
    for (const entry of journal.entries) {
      await fs.copyFile(
        path.join(sourceFolder, `${entry.tag}.sql`),
        path.join(folder, `${entry.tag}.sql`),
      );
    }
    try {
      await provisionDatabaseRoles({
        adminUrl: created.adminUrl,
        ownerUrl: preOwnerUrl,
        appUrl: preAppUrl,
      });
      await runProductionMigrations(preOwnerUrl, folder);
      await expect(
        applyRuntimeGrants(preOwnerUrl, { appRole: preAppRole }),
      ).resolves.toBeUndefined();
      await withConnection(preAppUrl, async (sql) => {
        const rows = await sql<{ relation: string | null }[]>`
          SELECT to_regclass('public.player_events')::text AS relation
        `;
        expect(rows[0]?.relation).toBeNull();
      });
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  it('keeps provisioning, migrations and grants idempotent', async () => {
    const flagsBefore = await roleFlags(appRole);
    const ownerBefore = await readRelationOwner(mainAdminUrl, 'public', 'audit_log');
    const beforeJournal = await journalCount(mainAdminUrl);
    await expect(assertOwnership(ownerUrl)).resolves.toBeUndefined();

    const second = await provisionDatabaseRoles({
      adminUrl: mainAdminUrl,
      ownerUrl,
      appUrl,
    });
    expect(second.changed).toBe(false);
    expect(second.createdRoles).toBe(0);
    expect(second.reassignedRelations).toBe(0);
    expect(second.reassignedTypes).toBe(0);
    expect(second.reassignedFunctions).toBe(0);

    await runProductionMigrations(ownerUrl, realMigrationsFolder);
    await applyRuntimeGrants(ownerUrl, { appRole });
    await runProductionMigrations(ownerUrl, realMigrationsFolder);
    await applyRuntimeGrants(ownerUrl, { appRole });
    await expect(journalCount(mainAdminUrl)).resolves.toBe(beforeJournal);
    await expect(roleFlags(appRole)).resolves.toEqual(flagsBefore);
    await expect(readRelationOwner(mainAdminUrl, 'public', 'audit_log')).resolves.toBe(ownerBefore);
    for (const privilege of ['SELECT', 'INSERT', 'DELETE']) {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_events', privilege),
      ).resolves.toBe(true);
    }
    for (const privilege of ['UPDATE', 'TRUNCATE']) {
      await expect(
        hasTablePrivilege(appSql, appRole, 'public.player_events', privilege),
      ).resolves.toBe(false);
    }
  });

  it('upgrades a legacy superuser-owned database and reassigns all object ownership', async () => {
    const created = await createBlankDatabase('upgrade');
    const superUrl = created.adminUrl;
    await runProductionMigrations(superUrl, realMigrationsFolder);

    const upOwnerRole = `minepanel_owner_up_${suffix}`;
    const upAppRole = `minepanel_app_up_${suffix}`;
    createdRoles.push(upOwnerRole, upAppRole);
    const upOwnerUrl = makeRoleUrl(upOwnerRole, `owner_up_pass_${suffix}`, created.name);
    const upAppUrl = makeRoleUrl(upAppRole, `app_up_pass_${suffix}`, created.name);

    const provisioned = await provisionDatabaseRoles({
      adminUrl: superUrl,
      ownerUrl: upOwnerUrl,
      appUrl: upAppUrl,
    });
    expect(provisioned.changed).toBe(true);
    await runProductionMigrations(upOwnerUrl, realMigrationsFolder);
    await applyRuntimeGrants(upOwnerUrl, { appRole: upAppRole });

    await expect(readDatabaseOwner(superUrl)).resolves.toBe(upOwnerRole);
    await expect(readRelationOwner(superUrl, 'public', 'users')).resolves.toBe(upOwnerRole);
    await expect(readRelationOwner(superUrl, 'public', 'audit_log')).resolves.toBe(upOwnerRole);
    await expect(readRelationOwner(superUrl, 'public', 'system_events')).resolves.toBe(upOwnerRole);
    await expect(readRelationOwner(superUrl, 'drizzle', '__drizzle_migrations')).resolves.toBe(
      upOwnerRole,
    );
    await expect(readTypeOwner(superUrl, 'public', 'actor_type')).resolves.toBe(upOwnerRole);
    await expect(readTypeOwner(superUrl, 'public', '_actor_type')).resolves.toBe(upOwnerRole);
    await expect(
      readFunctionOwner(superUrl, 'public', 'minepanel_append_only_guard'),
    ).resolves.toBe(upOwnerRole);

    await withConnection(upAppUrl, async (sql) => {
      await sql`
        INSERT INTO audit_log (id, actor_type, action, target_type, outcome, metadata)
        VALUES (${crypto.randomUUID()}, 'SYSTEM', 'server.create', 'server', 'SUCCESS', '{}'::jsonb)
      `;
      const denied = { code: '42501', message: expect.stringMatching(/permission denied/u) };
      await expect(sql`UPDATE audit_log SET action = 'x'`).rejects.toMatchObject(denied);
      await expect(sql`DELETE FROM audit_log`).rejects.toMatchObject(denied);
    });

    const second = await provisionDatabaseRoles({
      adminUrl: superUrl,
      ownerUrl: upOwnerUrl,
      appUrl: upAppUrl,
    });
    expect(second.changed).toBe(false);
    await expect(readDatabaseOwner(superUrl)).resolves.toBe(upOwnerRole);
  });

  it('fails closed on superuser-owned objects when only the migration role is configured', async () => {
    const created = await createBlankDatabase('guard');
    const superUrl = created.adminUrl;
    await runProductionMigrations(superUrl, realMigrationsFolder);

    const guardRole = `minepanel_owner_guard_${suffix}`;
    const guardPassword = `guard_pass_${suffix}`;
    createdRoles.push(guardRole);
    await adminSql.unsafe(`CREATE ROLE "${guardRole}" LOGIN PASSWORD '${guardPassword}'`);
    const guardUrl = makeRoleUrl(guardRole, guardPassword, created.name);

    await expect(assertOwnership(guardUrl)).rejects.toThrow(
      'Database objects are not owned by the migration role; run once with ADMIN_DATABASE_URL',
    );
  });
});
