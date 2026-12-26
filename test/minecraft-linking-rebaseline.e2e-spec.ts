/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { runProductionMigrations } from '../src/db/migrate';
import { applyRuntimeGrants, provisionDatabaseRoles } from '../src/db/roles';
import { assertSafeTestDatabase } from './test-database';

jest.setTimeout(120_000);

const SCRIPT = 'scripts/minecraft-linking-rebaseline.mjs';
const REAL_MIGRATIONS = `${process.cwd()}/drizzle`;
const FLAGS_ENV = {
  MINECRAFT_ACCOUNT_LINKING_ENABLED: 'false',
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED: 'false',
};

interface RunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runScript = (args: string[], env: Record<string, string | undefined>): RunResult => {
  const baseEnv = { ...process.env };
  delete baseEnv.MINECRAFT_LINKING_REBASELINE_DATABASE_URL;
  delete baseEnv.MINECRAFT_ACCOUNT_LINKING_ENABLED;
  delete baseEnv.MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED;
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...baseEnv, ...env })) {
    if (typeof value === 'string') merged[key] = value;
  }
  try {
    const stdout = execFileSync('bun', [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: merged,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
};

describe('Item 12 audited offline rebaseline command (PostgreSQL 16 e2e)', () => {
  let adminSql: postgres.Sql;
  let databaseUrl: string;
  let ownerUrl: string;
  let appUrl: string;
  const createdDatabases: string[] = [];
  const createdRoles: string[] = [];
  const userIds = { linked: 'rb-linked-user', legacy: 'rb-legacy-user', target: 'rb-target-user' };

  const makeRoleUrl = (role: string, password: string, database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${role}:${encodeURIComponent(password)}@${base.hostname}:${port}/${database}`;
  };

  const makeDatabaseUrl = (database: string): string => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const port = base.port || '5432';
    return `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${port}/${database}`;
  };

  const seed = async (sql: postgres.Sql) => {
    const now = Date.now();
    await sql`
      INSERT INTO users (id, email, username, minecraft_uuid, minecraft_name, minecraft_verified)
      VALUES
        (${userIds.linked}, 'rb-linked@example.test', 'rb_linked', NULL, NULL, false),
        (${userIds.target}, 'rb-target@example.test', 'rb_target', NULL, NULL, false),
        (${userIds.legacy}, 'rb-legacy@example.test', 'rb_legacy', '01234567-89ab-cdef-0123-456789abcdef', 'LegacyName', true)
    `;
    const refreshLinked = `rb-refresh-${crypto.randomUUID()}`;
    const refreshTarget = `rb-refresh-${crypto.randomUUID()}`;
    await sql`
      INSERT INTO refresh_tokens (id, token_id_hash, user_id, expires_at)
      VALUES
        (${refreshLinked}, ${crypto.createHash('sha256').update(refreshLinked).digest('hex')}, ${userIds.linked}, ${new Date(now + 86_400_000).toISOString()}),
        (${refreshTarget}, ${crypto.createHash('sha256').update(refreshTarget).digest('hex')}, ${userIds.target}, ${new Date(now + 86_400_000).toISOString()})
    `;
    const linkId = crypto.randomUUID();
    await sql`
      INSERT INTO minecraft_account_links (user_id, link_id, provider, java_uuid, java_name, linked_at, verified_at)
      VALUES
        (${userIds.linked}, ${linkId}, 'microsoft_java', '11111111-2222-4333-8444-555555555555', 'Steve', now(), now()),
        (${userIds.target}, ${crypto.randomUUID()}, 'microsoft_java', '22222222-3333-4444-8555-666666666666', 'Alex', now(), now())
    `;
    await sql`
      INSERT INTO minecraft_link_attempts
        (user_id, attempt_id, refresh_row_id, boot_epoch, state_digest, sealed_verifier, state, access_expires_at, refresh_expires_at, expires_at)
      VALUES
        (${userIds.linked}, ${crypto.randomUUID()}, ${refreshLinked}, 7, ${'a'.repeat(64)}, 'sealed-verifier-placeholder', 'AWAITING_PROVIDER', ${new Date(now + 600_000).toISOString()}, ${new Date(now + 86_400_000).toISOString()}, ${new Date(now + 600_000).toISOString()})
    `;
    await sql`
      INSERT INTO minecraft_link_stepups
        (user_id, nonce_digest, refresh_row_id, boot_epoch, action, link_id, expires_at)
      VALUES
        (${userIds.target}, ${'b'.repeat(64)}, ${refreshTarget}, 7, 'unlink', (SELECT link_id FROM minecraft_account_links WHERE user_id = ${userIds.target}), ${new Date(now + 120_000).toISOString()})
    `;
    await sql`
      INSERT INTO audit_log (id, actor_type, actor_id, action, target_type, target_id, outcome, metadata)
      VALUES (${crypto.randomUUID()}, 'SYSTEM', NULL, 'setup.admin.bootstrap', 'setup', NULL, 'SUCCESS', '{}'::jsonb)
    `;
    await sql`
      INSERT INTO system_events (id, type, actor_type, actor_id, target_type, target_id, payload)
      VALUES (${crypto.randomUUID()}, 'setup.completed', 'SYSTEM', NULL, 'setup', NULL, '{}'::jsonb)
    `;
  };

  const counts = async (sql: postgres.Sql) => {
    const [row] = await sql`
      SELECT
        (SELECT count(*)::int FROM minecraft_account_links) AS links,
        (SELECT count(*)::int FROM minecraft_link_attempts) AS attempts,
        (SELECT count(*)::int FROM minecraft_link_stepups) AS stepups,
        (SELECT count(*)::int FROM audit_log) AS audit,
        (SELECT count(*)::int FROM system_events) AS events
    `;
    return row;
  };

  beforeAll(async () => {
    const testUrl = assertSafeTestDatabase();
    adminSql = postgres(testUrl, { max: 1 });
    await adminSql`SELECT 1`;
    const database = `item12rb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await adminSql.unsafe(`CREATE DATABASE "${database}"`);
    createdDatabases.push(database);
    const ownerRole = `item12rb_owner_${crypto.randomBytes(4).toString('hex')}`;
    const appRole = `item12rb_app_${crypto.randomBytes(4).toString('hex')}`;
    createdRoles.push(ownerRole, appRole);
    databaseUrl = makeDatabaseUrl(database);
    ownerUrl = makeRoleUrl(ownerRole, `owner_pw_${ownerRole}`, database);
    appUrl = makeRoleUrl(appRole, `app_pw_${appRole}`, database);
    await provisionDatabaseRoles({ adminUrl: databaseUrl, ownerUrl, appUrl });
    await runProductionMigrations(ownerUrl, REAL_MIGRATIONS);
    await applyRuntimeGrants(ownerUrl, { appRole });
  });

  afterAll(async () => {
    if (adminSql !== undefined) {
      for (const name of createdDatabases) {
        await adminSql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      for (const role of createdRoles) {
        try {
          await adminSql.unsafe(`DROP ROLE IF EXISTS "${role.replaceAll('"', '""')}"`);
        } catch {
          // best effort
        }
      }
      await adminSql.end({ timeout: 5 });
    }
  });

  it('refuses missing confirmation, flag-on context, missing URL, runtime role and active sessions', async () => {
    const missingConfirm = runScript([], {
      ...FLAGS_ENV,
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: ownerUrl,
    });
    expect(missingConfirm.status).not.toBe(0);
    expect(missingConfirm.stderr).toContain('--confirm-rebaseline');

    const flagsOn = runScript(['--confirm-rebaseline'], {
      MINECRAFT_ACCOUNT_LINKING_ENABLED: 'true',
      MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED: 'false',
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: ownerUrl,
    });
    expect(flagsOn.status).not.toBe(0);
    expect(flagsOn.stderr).toContain('must be unset or exactly false');

    const missingUrl = runScript(['--confirm-rebaseline'], FLAGS_ENV);
    expect(missingUrl.status).not.toBe(0);
    expect(missingUrl.stderr).toContain('MINECRAFT_LINKING_REBASELINE_DATABASE_URL is required');
    expect(missingUrl.stderr).not.toContain('postgresql://');
    expect(missingUrl.stderr).not.toContain('postgres://');

    const runtimeRole = runScript(['--confirm-rebaseline'], {
      ...FLAGS_ENV,
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: appUrl,
    });
    expect(runtimeRole.status).not.toBe(0);
    expect(runtimeRole.stderr).toContain('refusing runtime application role');

    const ownerSql = postgres(ownerUrl, { max: 1 });
    await ownerSql`SELECT 1`;
    try {
      const activeSession = runScript(['--confirm-rebaseline'], {
        ...FLAGS_ENV,
        MINECRAFT_LINKING_REBASELINE_DATABASE_URL: ownerUrl,
      });
      expect(activeSession.status).not.toBe(0);
      expect(activeSession.stderr).toContain('other active database session');
    } finally {
      await ownerSql.end({ timeout: 5 });
    }
  });

  it('removes Item 12 rows in one transaction, appends audit/event evidence and preserves legacy data', async () => {
    const ownerSql = postgres(ownerUrl, { max: 1 });
    await seed(ownerSql);
    const before = await counts(ownerSql);
    await ownerSql.end({ timeout: 5 });
    expect(before).toMatchObject({ links: 2, attempts: 1, stepups: 1, audit: 1, events: 1 });

    const run = runScript(['--confirm-rebaseline'], {
      ...FLAGS_ENV,
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: ownerUrl,
    });
    if (run.status !== 0) throw new Error(`rebaseline run failed: ${run.stderr}`);
    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).not.toContain('postgresql://');
    expect(run.stdout).not.toContain('owner_pw');
    const summary = JSON.parse(run.stdout.trim()) as {
      ok: boolean;
      deletedLinks: number;
      deletedAttempts: number;
      deletedStepups: number;
      legacyUsersWithUuid: number;
      remaining: { links: number; attempts: number; stepups: number };
      auditId: string;
      eventId: string;
    };
    expect(summary.ok).toBe(true);
    expect(summary.deletedLinks).toBe(2);
    expect(summary.deletedAttempts).toBe(1);
    expect(summary.deletedStepups).toBe(1);
    expect(summary.legacyUsersWithUuid).toBe(1);
    expect(summary.remaining).toEqual({ links: 0, attempts: 0, stepups: 0 });

    const verifySql = postgres(ownerUrl, { max: 1 });
    try {
      const after = await counts(verifySql);
      expect(after).toMatchObject({ links: 0, attempts: 0, stepups: 0, audit: 2, events: 2 });
      const [legacy] = await verifySql`
        SELECT minecraft_uuid, minecraft_name, minecraft_verified FROM users WHERE id = ${userIds.legacy}
      `;
      expect(legacy).toEqual({
        minecraft_uuid: '01234567-89ab-cdef-0123-456789abcdef',
        minecraft_name: 'LegacyName',
        minecraft_verified: true,
      });
      const [existingAudit] = await verifySql`
        SELECT count(*)::int AS count FROM audit_log WHERE action = 'setup.admin.bootstrap'
      `;
      expect(existingAudit?.count).toBe(1);
      const [auditRow] = await verifySql`
        SELECT actor_type, actor_id, action, outcome, metadata FROM audit_log WHERE id = ${summary.auditId}
      `;
      expect(auditRow?.actor_type).toBe('SYSTEM');
      expect(auditRow?.actor_id).toBeNull();
      expect(auditRow?.action).toBe('user.minecraft_link.rebaseline');
      expect(auditRow?.outcome).toBe('SUCCESS');
      expect(auditRow?.metadata).toMatchObject({
        provider: 'microsoft_java',
        changeKind: 'rebaseline',
        reason: 'restore_quarantine',
        deletedLinks: 2,
        deletedAttempts: 1,
        deletedStepups: 1,
      });
      const [eventRow] = await verifySql`
        SELECT type, actor_type, payload FROM system_events WHERE id = ${summary.eventId}
      `;
      expect(eventRow?.type).toBe('user.minecraft_link.rebaselined');
      expect(eventRow?.actor_type).toBe('SYSTEM');
      expect(eventRow?.payload).toMatchObject({ changeKind: 'rebaseline', deletedLinks: 2 });
      const [sessions] = await verifySql`
        SELECT count(*)::int AS count FROM refresh_tokens
      `;
      expect(sessions?.count).toBe(2);
    } finally {
      await verifySql.end({ timeout: 5 });
    }

    const rerun = runScript(['--confirm-rebaseline'], {
      ...FLAGS_ENV,
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: ownerUrl,
    });
    expect(rerun.status).toBe(0);
    const rerunSummary = JSON.parse(rerun.stdout.trim()) as {
      deletedLinks: number;
      deletedAttempts: number;
      deletedStepups: number;
    };
    expect(rerunSummary).toMatchObject({ deletedLinks: 0, deletedAttempts: 0, deletedStepups: 0 });
  });

  it('refuses a database without the Item 12 schema', async () => {
    const blank = `item12rb_blank_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await adminSql.unsafe(`CREATE DATABASE "${blank}"`);
    createdDatabases.push(blank);
    const blankUrl = makeDatabaseUrl(blank);
    const sql = postgres(blankUrl, { max: 1 });
    await sql`SELECT 1`;
    await sql.end({ timeout: 5 });
    const run = runScript(['--confirm-rebaseline'], {
      ...FLAGS_ENV,
      MINECRAFT_LINKING_REBASELINE_DATABASE_URL: blankUrl,
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Item 12 schema not present');
  });
});
