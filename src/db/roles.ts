import postgres from 'postgres';

const ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/u;

const hasUnsafePasswordCharacter = (value: string): boolean => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) return true;
    if (
      codePoint <= 0x1f ||
      codePoint === 0x7f ||
      codePoint === 0x5c ||
      codePoint === 0x3c ||
      codePoint === 0x3e
    ) {
      return true;
    }
  }
  return false;
};

export interface DatabaseRoleIdentity {
  role: string;
  password: string;
  database: string;
  host: string;
  port: string;
}

export interface RolePair {
  owner: DatabaseRoleIdentity;
  app: DatabaseRoleIdentity;
}

export interface RoleProvisionInput {
  adminUrl: string;
  ownerUrl: string;
  appUrl: string;
}

export interface RuntimeGrantsInput {
  appRole: string;
}

export interface RoleProvisionResult {
  changed: boolean;
  createdRoles: number;
  reassignedRelations: number;
  reassignedTypes: number;
  reassignedFunctions: number;
}

interface SuperuserRow {
  rolsuper: boolean;
}

interface RoleExistsRow {
  role_name: string;
}

interface MemberRoleRow {
  member_role: string;
}

interface RelationOwnerRow {
  schema_name: string;
  relation_name: string;
  relation_kind: string;
}

interface TypeOwnerRow {
  schema_name: string;
  type_name: string;
}

interface FunctionOwnerRow {
  schema_name: string;
  function_name: string;
  identity_arguments: string;
}

interface OwnershipSummaryRow {
  current_role: string;
  database_owner: string;
  foreign_relations: number;
  foreign_types: number;
  foreign_functions: number;
}

interface AppendOnlyTableRow {
  schema_name: string;
  relation_name: string;
}

const quotePgIdentifier = (name: string): string => {
  if (name.length === 0 || name.includes('\u0000')) {
    throw new Error('Invalid SQL identifier');
  }
  return `"${name.replaceAll('"', '""')}"`;
};

const quotePgLiteral = (value: string): string => {
  if (value.includes('\u0000')) {
    throw new Error('Invalid SQL literal');
  }
  return `'${value.replaceAll("'", "''")}'`;
};

const assertRoleName = (role: string): string => {
  if (!ROLE_NAME_PATTERN.test(role)) {
    throw new Error('Invalid database role name');
  }
  return role;
};

const assertDatabaseName = (database: string): string => {
  if (!ROLE_NAME_PATTERN.test(database)) {
    throw new Error('Invalid database name');
  }
  return database;
};

const assertRolePassword = (password: string): string => {
  if (password.length === 0 || hasUnsafePasswordCharacter(password)) {
    throw new Error('Invalid database role password');
  }
  return password;
};

export const staticConfigurationMessages: readonly string[] = [
  'Invalid database URL',
  'Invalid database role name',
  'Invalid database name',
  'Invalid database role password',
  'Invalid SQL identifier',
  'Invalid SQL literal',
  'runtime role must not be the migration role',
  'migration and runtime database URLs must target the same database',
  'migration and runtime database URLs must target the same host and port',
  'admin, migration and runtime database URLs must target the same database',
  'admin, migration and runtime database URLs must target the same host and port',
  'ADMIN_DATABASE_URL role must differ from the migration and runtime roles',
  'ADMIN_DATABASE_URL must be a superuser connection',
  'Migration database URL must connect as the migration role',
  'Database objects are not owned by the migration role; run once with ADMIN_DATABASE_URL',
];

export const parseRoleFromUrl = (url: string): DatabaseRoleIdentity => {
  if (url.length === 0 || url !== url.trim()) {
    throw new Error('Invalid database URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid database URL');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Invalid database URL');
  }

  let role: string;
  let password: string;
  let database: string;
  try {
    role = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
    database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''));
  } catch {
    throw new Error('Invalid database URL');
  }

  return {
    role: assertRoleName(role),
    password: assertRolePassword(password),
    database: assertDatabaseName(database),
    host: parsed.hostname.toLowerCase(),
    port: parsed.port.length > 0 ? parsed.port : '5432',
  };
};

export const parseDistinctRoleUrls = (ownerUrl: string, appUrl: string): RolePair => {
  const owner = parseRoleFromUrl(ownerUrl);
  const app = parseRoleFromUrl(appUrl);
  if (owner.role === app.role) {
    throw new Error('runtime role must not be the migration role');
  }
  if (owner.database !== app.database) {
    throw new Error('migration and runtime database URLs must target the same database');
  }
  if (owner.host !== app.host || owner.port !== app.port) {
    throw new Error('migration and runtime database URLs must target the same host and port');
  }
  return { owner, app };
};

const roleExists = async (sql: postgres.Sql, role: string): Promise<boolean> => {
  const rows = await sql<RoleExistsRow[]>`
    SELECT rolname AS role_name FROM pg_roles WHERE rolname = ${role} LIMIT 1
  `;
  return rows.length > 0;
};

const provisionOneRole = async (
  sql: postgres.Sql,
  identity: DatabaseRoleIdentity,
): Promise<boolean> => {
  const existed = await roleExists(sql, identity.role);
  if (!existed) {
    await sql.unsafe(`CREATE ROLE ${quotePgIdentifier(identity.role)} LOGIN`);
  }

  await sql.unsafe(
    `ALTER ROLE ${quotePgIdentifier(identity.role)} WITH LOGIN NOSUPERUSER NOCREATEDB ` +
      `NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS ` +
      `PASSWORD ${quotePgLiteral(identity.password)}`,
  );
  return !existed;
};

const revokeAllMemberships = async (sql: postgres.Sql, role: string): Promise<number> => {
  const memberships = await sql<MemberRoleRow[]>`
    SELECT m.rolname AS member_role
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.member
      JOIN pg_roles m ON m.oid = am.roleid
     WHERE r.rolname = ${role}
  `;
  for (const membership of memberships) {
    await sql.unsafe(
      `REVOKE ${quotePgIdentifier(membership.member_role)} FROM ${quotePgIdentifier(role)}`,
    );
  }
  return memberships.length;
};

const relationObjectKind = (relkind: string): string => {
  if (relkind === 'S') return 'SEQUENCE';
  if (relkind === 'v') return 'VIEW';
  if (relkind === 'm') return 'MATERIALIZED VIEW';
  if (relkind === 'f') return 'FOREIGN TABLE';
  return 'TABLE';
};

const sweepOwnership = async (
  sql: postgres.Sql,
  ownerRole: string,
): Promise<{ relations: number; types: number; functions: number }> => {
  const relations = await sql<RelationOwnerRow[]>`
    SELECT n.nspname AS schema_name, c.relname AS relation_name, c.relkind AS relation_kind
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'drizzle')
       AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
       AND pg_get_userbyid(c.relowner) <> ${ownerRole}
       AND NOT (
         c.relkind = 'S'
         AND EXISTS (
           SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_class'::regclass
              AND d.objid = c.oid
              AND d.deptype IN ('a', 'i')
         )
       )
  `;
  for (const row of relations) {
    await sql.unsafe(
      `ALTER ${relationObjectKind(row.relation_kind)} ` +
        `${quotePgIdentifier(row.schema_name)}.${quotePgIdentifier(row.relation_name)} ` +
        `OWNER TO ${quotePgIdentifier(ownerRole)}`,
    );
  }

  const types = await sql<TypeOwnerRow[]>`
    SELECT n.nspname AS schema_name, t.typname AS type_name
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname IN ('public', 'drizzle')
       AND t.typtype IN ('e', 'd', 'r')
       AND pg_get_userbyid(t.typowner) <> ${ownerRole}
  `;
  for (const row of types) {
    await sql.unsafe(
      `ALTER TYPE ${quotePgIdentifier(row.schema_name)}.${quotePgIdentifier(row.type_name)} ` +
        `OWNER TO ${quotePgIdentifier(ownerRole)}`,
    );
  }

  const functions = await sql<FunctionOwnerRow[]>`
    SELECT n.nspname AS schema_name, p.proname AS function_name,
           pg_get_function_identity_arguments(p.oid) AS identity_arguments
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'drizzle')
       AND p.prokind = 'f'
       AND pg_get_userbyid(p.proowner) <> ${ownerRole}
  `;
  for (const row of functions) {
    await sql.unsafe(
      `ALTER FUNCTION ${quotePgIdentifier(row.schema_name)}.` +
        `${quotePgIdentifier(row.function_name)}(${row.identity_arguments}) ` +
        `OWNER TO ${quotePgIdentifier(ownerRole)}`,
    );
  }

  return { relations: relations.length, types: types.length, functions: functions.length };
};

export async function provisionDatabaseRoles(
  input: RoleProvisionInput,
): Promise<RoleProvisionResult> {
  const { owner, app } = parseDistinctRoleUrls(input.ownerUrl, input.appUrl);
  const admin = parseRoleFromUrl(input.adminUrl);
  if (admin.role === owner.role || admin.role === app.role) {
    throw new Error('ADMIN_DATABASE_URL role must differ from the migration and runtime roles');
  }
  if (admin.database !== owner.database) {
    throw new Error('admin, migration and runtime database URLs must target the same database');
  }
  if (admin.host !== owner.host || admin.port !== owner.port) {
    throw new Error(
      'admin, migration and runtime database URLs must target the same host and port',
    );
  }

  const sql = postgres(input.adminUrl, { max: 1 });
  try {
    const superRows = await sql<SuperuserRow[]>`
      SELECT rolsuper FROM pg_roles WHERE rolname = current_user
    `;
    if (superRows.length === 0 || superRows[0].rolsuper !== true) {
      throw new Error('ADMIN_DATABASE_URL must be a superuser connection');
    }

    let createdRoles = 0;
    for (const identity of [owner, app]) {
      if (await provisionOneRole(sql, identity)) {
        createdRoles += 1;
      }
    }

    let membershipsRevoked = 0;
    for (const identity of [owner, app]) {
      membershipsRevoked += await revokeAllMemberships(sql, identity.role);
    }

    await sql.unsafe(
      `ALTER DATABASE ${quotePgIdentifier(owner.database)} OWNER TO ${quotePgIdentifier(owner.role)}`,
    );
    await sql.unsafe(
      `DO $do$ BEGIN IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') ` +
        `THEN ALTER SCHEMA drizzle OWNER TO ${quotePgIdentifier(owner.role)}; END IF; END $do$;`,
    );

    const swept = await sweepOwnership(sql, owner.role);
    const changed =
      createdRoles > 0 ||
      membershipsRevoked > 0 ||
      swept.relations > 0 ||
      swept.types > 0 ||
      swept.functions > 0;
    return {
      changed,
      createdRoles,
      reassignedRelations: swept.relations,
      reassignedTypes: swept.types,
      reassignedFunctions: swept.functions,
    };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function assertOwnership(databaseUrl: string): Promise<void> {
  const identity = parseRoleFromUrl(databaseUrl);
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const rows = await sql<OwnershipSummaryRow[]>`
      SELECT current_user AS current_role,
             pg_get_userbyid(d.datdba) AS database_owner,
             (
               SELECT count(*)::int
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname IN ('public', 'drizzle')
                  AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
                  AND pg_get_userbyid(c.relowner) <> current_user
             ) AS foreign_relations,
             (
               SELECT count(*)::int
                 FROM pg_type t
                 JOIN pg_namespace n ON n.oid = t.typnamespace
                WHERE n.nspname IN ('public', 'drizzle')
                  AND t.typtype IN ('e', 'd', 'r')
                  AND pg_get_userbyid(t.typowner) <> current_user
             ) AS foreign_types,
             (
               SELECT count(*)::int
                 FROM pg_proc p
                 JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname IN ('public', 'drizzle')
                  AND p.prokind = 'f'
                  AND pg_get_userbyid(p.proowner) <> current_user
             ) AS foreign_functions
        FROM pg_database d
       WHERE d.datname = current_database()
    `;
    const summary = rows[0];
    if (
      !summary ||
      summary.current_role !== identity.role ||
      summary.database_owner !== identity.role ||
      summary.foreign_relations > 0 ||
      summary.foreign_types > 0 ||
      summary.foreign_functions > 0
    ) {
      throw new Error(
        'Database objects are not owned by the migration role; run once with ADMIN_DATABASE_URL',
      );
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function applyRuntimeGrants(
  ownerUrl: string,
  input: RuntimeGrantsInput,
): Promise<void> {
  const owner = parseRoleFromUrl(ownerUrl);
  const appRole = assertRoleName(input.appRole);
  if (owner.role === appRole) {
    throw new Error('runtime role must not be the migration role');
  }

  const ownerIdent = quotePgIdentifier(owner.role);
  const appIdent = quotePgIdentifier(appRole);
  const databaseIdent = quotePgIdentifier(owner.database);
  const sql = postgres(ownerUrl, { max: 1 });
  try {
    const currentRows = await sql<{ current_role: string }[]>`
      SELECT current_user AS current_role
    `;
    if (currentRows.length === 0 || currentRows[0].current_role !== owner.role) {
      throw new Error('Migration database URL must connect as the migration role');
    }

    await sql.unsafe(`REVOKE ALL ON DATABASE ${databaseIdent} FROM PUBLIC`);
    await sql.unsafe(`GRANT CONNECT ON DATABASE ${databaseIdent} TO ${appIdent}`);
    await sql.unsafe('REVOKE ALL ON SCHEMA public FROM PUBLIC');
    await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${appIdent}`);

    await sql.unsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appIdent}`,
    );
    await sql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${appIdent}`);

    const appendOnlyTables = await sql<AppendOnlyTableRow[]>`
      SELECT DISTINCT n.nspname AS schema_name, c.relname AS relation_name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal
         AND p.proname = 'minepanel_append_only_guard'
         AND n.nspname = 'public'
    `;
    for (const row of appendOnlyTables) {
      const relation = `${quotePgIdentifier(row.schema_name)}.${quotePgIdentifier(row.relation_name)}`;
      await sql.unsafe(
        `REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON ${relation} FROM ${appIdent}`,
      );
      await sql.unsafe(`GRANT SELECT, INSERT ON ${relation} TO ${appIdent}`);
    }

    await sql.unsafe(
      `GRANT EXECUTE ON FUNCTION public.minepanel_append_only_guard() TO ${appIdent}`,
    );
    const emailRevisionFn = await sql<{ proc: string | null }[]>`
      SELECT to_regprocedure('public.minepanel_users_email_revision_bump()')::text AS proc
    `;
    if (emailRevisionFn[0]?.proc !== null && emailRevisionFn[0]?.proc !== undefined) {
      await sql.unsafe(
        `GRANT EXECUTE ON FUNCTION public.minepanel_users_email_revision_bump() TO ${appIdent}`,
      );
    }

    for (const table of [
      'notification_control',
      'notification_preferences',
      'notification_rules',
      'notification_inbox',
      'notification_dedupe',
      'notification_email_contacts',
      'notification_email_challenges',
      'notification_deliveries',
      'notification_rate_buckets',
    ]) {
      const rows = await sql<{ relation: string | null }[]>`
        SELECT to_regclass(${`public.${table}`})::text AS relation
      `;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(`REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`);
      const verbs =
        table === 'notification_control'
          ? 'SELECT, INSERT, UPDATE'
          : 'SELECT, INSERT, UPDATE, DELETE';
      await sql.unsafe(`GRANT ${verbs} ON public.${table} TO ${appIdent}`);
      if (table === 'notification_inbox') {
        await sql.unsafe(`REVOKE UPDATE ON public.notification_inbox FROM ${appIdent}`);
        await sql.unsafe(`GRANT UPDATE (read_at) ON public.notification_inbox TO ${appIdent}`);
      }
    }
    for (const table of [
      'minecraft_account_links',
      'minecraft_link_attempts',
      'minecraft_link_stepups',
    ]) {
      const rows = await sql<{ relation: string | null }[]>`
        SELECT to_regclass(${`public.${table}`})::text AS relation
      `;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(
        `REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`,
      );
      if (table === 'minecraft_account_links') {
        await sql.unsafe(
          `GRANT SELECT, INSERT, DELETE ON public.minecraft_account_links TO ${appIdent}`,
        );
        await sql.unsafe(
          `GRANT UPDATE (java_name, verified_at) ON public.minecraft_account_links TO ${appIdent}`,
        );
      } else if (table === 'minecraft_link_attempts') {
        await sql.unsafe(
          `GRANT SELECT, INSERT, DELETE ON public.minecraft_link_attempts TO ${appIdent}`,
        );
        await sql.unsafe(
          `GRANT UPDATE (state, sealed_verifier, failure_code, staged_java_uuid, staged_java_name, verified_at, receipt_digest, updated_at) ON public.minecraft_link_attempts TO ${appIdent}`,
        );
      } else {
        await sql.unsafe(
          `GRANT SELECT, INSERT, DELETE ON public.minecraft_link_stepups TO ${appIdent}`,
        );
      }
    }
    // Item 13 offline player UUID linking: runtime SELECT/INSERT/DELETE only
    // (delete/insert supersede and rename; no UPDATE, DDL, TRUNCATE,
    // REFERENCES or TRIGGER). Re-applied after the blanket sweeps.
    for (const table of ['offline_player_links', 'offline_player_link_intents']) {
      const rows = await sql<{ relation: string | null }[]>`
        SELECT to_regclass(${`public.${table}`})::text AS relation
      `;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(
        `REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`,
      );
      await sql.unsafe(`GRANT SELECT, INSERT, DELETE ON public.${table} TO ${appIdent}`);
    }
    // Item 14 extension Gate A least-privilege table grants, re-applied after
    // the blanket ALL TABLES and default-privilege sweeps. Enrollments are
    // operator-owned (runtime SELECT only); sets/extensions have no runtime
    // DELETE; operations keep DELETE only for indexed terminal cleanup.
    for (const table of [
      'server_extension_enrollments',
      'server_extension_sets',
      'server_extensions',
      'server_extension_operations',
    ]) {
      const rows = await sql<
        { relation: string | null }[]
      >`SELECT to_regclass(${`public.${table}`})::text AS relation`;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(
        `REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`,
      );
      if (table === 'server_extension_enrollments') {
        await sql.unsafe(`GRANT SELECT ON public.${table} TO ${appIdent}`);
      } else if (table === 'server_extension_operations') {
        await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO ${appIdent}`);
      } else {
        await sql.unsafe(`GRANT SELECT, INSERT, UPDATE ON public.${table} TO ${appIdent}`);
      }
    }
    await sql.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${ownerIdent} IN SCHEMA public ` +
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${appIdent}`,
    );

    // Player telemetry is intentionally not append-only: retention deletes old
    // rows, but event content is immutable while it exists. Re-apply the narrow
    // exception after the ALL TABLES and default-privilege sweeps so repeated
    // migrate/startup runs cannot silently restore UPDATE/TRUNCATE.
    const playerEvents = await sql<{ relation: string | null }[]>`
      SELECT to_regclass('public.player_events')::text AS relation
    `;
    if (playerEvents[0]?.relation !== null && playerEvents[0]?.relation !== undefined) {
      await sql.unsafe(
        `REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON public.player_events FROM ${appIdent}`,
      );
      await sql.unsafe(`GRANT SELECT, INSERT, DELETE ON public.player_events TO ${appIdent}`);
    }
    const cleanup = await sql<{ relation: string | null }[]>`
      SELECT to_regclass('public.player_telemetry_cleanup')::text AS relation
    `;
    if (cleanup[0]?.relation !== null && cleanup[0]?.relation !== undefined) {
      await sql.unsafe(
        `REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.player_telemetry_cleanup FROM ${appIdent}`,
      );
      await sql.unsafe(
        `GRANT SELECT, INSERT, UPDATE ON public.player_telemetry_cleanup TO ${appIdent}`,
      );
    }
    const sessions = await sql<{ relation: string | null }[]>`
      SELECT to_regclass('public.player_sessions')::text AS relation
    `;
    if (sessions[0]?.relation !== null && sessions[0]?.relation !== undefined) {
      await sql.unsafe(
        `REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.player_sessions FROM ${appIdent}`,
      );
      await sql.unsafe(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_sessions TO ${appIdent}`,
      );
    }
    for (const table of [
      'scheduler_control',
      'scheduler_definitions',
      'scheduler_runs',
      'scheduler_requests',
    ]) {
      const rows = await sql<{ relation: string | null }[]>`
        SELECT to_regclass(${`public.${table}`})::text AS relation
      `;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(`REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`);
      await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO ${appIdent}`);
    }
    for (const table of ['server_file_enrollment', 'server_file_operations']) {
      const rows = await sql<{ relation: string | null }[]>`
        SELECT to_regclass(${`public.${table}`})::text AS relation
      `;
      if (rows[0]?.relation === null || rows[0]?.relation === undefined) continue;
      await sql.unsafe(`REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.${table} FROM ${appIdent}`);
      await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO ${appIdent}`);
    }
    await sql.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${ownerIdent} IN SCHEMA public ` +
        `GRANT USAGE, SELECT ON SEQUENCES TO ${appIdent}`,
    );

    const appLiteral = quotePgLiteral(appRole);
    await sql.unsafe(
      `DO $do$ BEGIN IF to_regclass('public.player_events') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.player_events', 'UPDATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.player_events', 'TRUNCATE')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains write privileges on player_events'; ` +
        `END IF; END $do$;`,
    );
    await sql.unsafe(
      `DO $do$ BEGIN IF to_regclass('public.player_telemetry_cleanup') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.player_telemetry_cleanup', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.player_telemetry_cleanup', 'TRUNCATE')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains delete privileges on player_telemetry_cleanup'; ` +
        `END IF; END $do$;`,
    );
    await sql.unsafe(
      `DO $do$ BEGIN IF to_regclass('public.player_sessions') IS NOT NULL AND ` +
        `has_table_privilege(${appLiteral}, 'public.player_sessions', 'TRUNCATE') ` +
        `THEN RAISE EXCEPTION 'runtime role retains truncate on player_sessions'; ` +
        `END IF; END $do$;`,
    );
    await sql.unsafe(
      `DO $do$ BEGIN IF has_table_privilege(${appLiteral}, 'public.audit_log', 'UPDATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.audit_log', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.audit_log', 'TRUNCATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.system_events', 'UPDATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.system_events', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.system_events', 'TRUNCATE') ` +
        `THEN RAISE EXCEPTION 'runtime role retains write privileges on append-only tables'; ` +
        `END IF; END $do$;`,
    );
    await sql.unsafe(
      `DO $do$ BEGIN ` +
        `IF to_regclass('public.server_extension_enrollments') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'INSERT') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'UPDATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'TRUNCATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'REFERENCES') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_enrollments', 'TRIGGER')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains forbidden privileges on server_extension_enrollments'; END IF; ` +
        `IF to_regclass('public.server_extension_sets') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.server_extension_sets', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_sets', 'TRUNCATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_sets', 'REFERENCES') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_sets', 'TRIGGER')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains forbidden privileges on server_extension_sets'; END IF; ` +
        `IF to_regclass('public.server_extensions') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.server_extensions', 'DELETE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extensions', 'TRUNCATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extensions', 'REFERENCES') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extensions', 'TRIGGER')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains forbidden privileges on server_extensions'; END IF; ` +
        `IF to_regclass('public.server_extension_operations') IS NOT NULL AND (` +
        `has_table_privilege(${appLiteral}, 'public.server_extension_operations', 'TRUNCATE') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_operations', 'REFERENCES') ` +
        `OR has_table_privilege(${appLiteral}, 'public.server_extension_operations', 'TRIGGER')) ` +
        `THEN RAISE EXCEPTION 'runtime role retains forbidden privileges on server_extension_operations'; END IF; ` +
        `END $do$;`,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
