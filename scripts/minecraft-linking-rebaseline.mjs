#!/usr/bin/env bun
// Audited offline rebaseline for Item 12 Microsoft Minecraft account linking.
//
// Run only for a point-in-time restore that was brought up under quarantine
// (MINECRAFT_ACCOUNT_LINKING_ENABLED=false and
// MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false) before reopening Item 12.
// In one transaction it removes restored Item 12 links, attempts and step-up
// intents, and appends one audit row (user.minecraft_link.rebaseline) plus one
// system event (user.minecraft_link.rebaselined). It never touches legacy
// users.minecraft_uuid / minecraft_name / minecraft_verified, existing audit or
// system-event rows, or any other table. No HTTP API, no enablement.
//
// Usage:
//   MINECRAFT_LINKING_REBASELINE_DATABASE_URL=postgresql://<owner-or-admin>@host/db \
//   MINECRAFT_ACCOUNT_LINKING_ENABLED=false \
//   MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED=false \
//   bun scripts/minecraft-linking-rebaseline.mjs --confirm-rebaseline
import crypto from 'node:crypto';
import postgres from 'postgres';

const CONFIRM_FLAG = '--confirm-rebaseline';
const URL_ENV = 'MINECRAFT_LINKING_REBASELINE_DATABASE_URL';
const REBASELINE_LOCK_KEY = 7337;
const AUDIT_ACTION = 'user.minecraft_link.rebaseline';
const SYSTEM_EVENT_TYPE = 'user.minecraft_link.rebaselined';
const FLAG_ENVS = [
  'MINECRAFT_ACCOUNT_LINKING_ENABLED',
  'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED',
];

class RebaselineError extends Error {}

const fail = (message) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exit(1);
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    process.stdout.write(
      `usage: ${URL_ENV}=postgresql://<owner-or-admin>@host/db bun scripts/minecraft-linking-rebaseline.mjs ${CONFIRM_FLAG}\n`,
    );
    return;
  }
  const unknown = args.filter((arg) => arg !== CONFIRM_FLAG);
  if (unknown.length > 0) fail('unknown arguments');
  if (!args.includes(CONFIRM_FLAG)) fail(`explicit ${CONFIRM_FLAG} is required`);

  for (const name of FLAG_ENVS) {
    const value = process.env[name];
    if (value !== undefined && value !== 'false') {
      fail(`${name} must be unset or exactly false during restore quarantine`);
    }
  }

  const rawUrl = process.env[URL_ENV];
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    fail(`${URL_ENV} is required`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(`${URL_ENV} is not a valid PostgreSQL URL`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    fail(`${URL_ENV} must be a PostgreSQL URL`);
  }

  const sql = postgres(rawUrl, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 5,
    onnotice: () => {},
  });

  try {
    const preflight = await sql`
      SELECT
        current_database() AS database,
        current_user AS role,
        (SELECT datistemplate FROM pg_database WHERE datname = current_database()) AS is_template,
        (
          to_regclass('public.minecraft_account_links') IS NOT NULL AND
          to_regclass('public.minecraft_link_attempts') IS NOT NULL AND
          to_regclass('public.minecraft_link_stepups') IS NOT NULL AND
          to_regclass('public.audit_log') IS NOT NULL AND
          to_regclass('public.system_events') IS NOT NULL AND
          to_regclass('public.users') IS NOT NULL
        ) AS tables_present,
        CASE WHEN to_regclass('public.minecraft_account_links') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.minecraft_account_links', 'DELETE') ELSE false END AS can_delete_links,
        CASE WHEN to_regclass('public.minecraft_link_attempts') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.minecraft_link_attempts', 'DELETE') ELSE false END AS can_delete_attempts,
        CASE WHEN to_regclass('public.minecraft_link_stepups') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.minecraft_link_stepups', 'DELETE') ELSE false END AS can_delete_stepups,
        CASE WHEN to_regclass('public.audit_log') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.audit_log', 'INSERT') ELSE false END AS can_audit,
        CASE WHEN to_regclass('public.system_events') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.system_events', 'INSERT') ELSE false END AS can_event,
        CASE WHEN to_regclass('public.audit_log') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.audit_log', 'UPDATE') ELSE false END AS elevated_audit,
        CASE WHEN to_regclass('public.audit_log') IS NOT NULL
          THEN has_table_privilege(current_user, 'public.audit_log', 'DELETE') ELSE false END AS elevated_audit_delete,
        (
          SELECT count(*)::int FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND backend_type = 'client backend'
        ) AS other_sessions
    `;
    const check = preflight[0];
    if (check === undefined) fail('preflight query returned no row');
    if (check.is_template === true) fail('refusing to run against a template database');
    if (check.tables_present !== true) {
      fail('Item 12 schema not present (migration 0035 has not been applied)');
    }
    if (check.elevated_audit !== true || check.elevated_audit_delete !== true) {
      fail(
        'refusing runtime application role: use the database owner or admin URL (elevated audit_log privilege required)',
      );
    }
    if (
      check.can_delete_links !== true ||
      check.can_delete_attempts !== true ||
      check.can_delete_stepups !== true ||
      check.can_audit !== true ||
      check.can_event !== true
    ) {
      fail('database role lacks required DELETE on Item 12 tables or INSERT on audit/event tables');
    }
    if (Number(check.other_sessions) > 0) {
      fail(
        `refusing offline rebaseline with ${Number(check.other_sessions)} other active database session(s); stop the backend/migrate services first`,
      );
    }

    const result = await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '250ms'`;
      await tx`SET LOCAL statement_timeout = '5s'`;
      const lockRows = await tx`SELECT pg_try_advisory_xact_lock(${REBASELINE_LOCK_KEY}) AS locked`;
      if (lockRows[0]?.locked !== true) {
        throw new RebaselineError('another Item 12 rebaseline is already running');
      }
      await tx`LOCK TABLE minecraft_link_stepups, minecraft_link_attempts, minecraft_account_links IN ACCESS EXCLUSIVE MODE`;
      const [existing] = await tx`
        SELECT
          (SELECT count(*)::int FROM minecraft_account_links) AS links,
          (SELECT count(*)::int FROM minecraft_link_attempts) AS attempts,
          (SELECT count(*)::int FROM minecraft_link_stepups) AS stepups
      `;
      const deletedStepups = await tx`DELETE FROM minecraft_link_stepups RETURNING user_id`;
      const deletedAttempts = await tx`DELETE FROM minecraft_link_attempts RETURNING user_id`;
      const deletedLinks = await tx`DELETE FROM minecraft_account_links RETURNING user_id`;
      const [legacy] = await tx`
        SELECT count(*)::int AS legacy FROM users WHERE minecraft_uuid IS NOT NULL
      `;
      const counts = {
        deletedLinks: deletedLinks.length,
        deletedAttempts: deletedAttempts.length,
        deletedStepups: deletedStepups.length,
      };
      const metadata = {
        provider: 'microsoft_java',
        changeKind: 'rebaseline',
        reason: 'restore_quarantine',
        ...counts,
        linksBefore: Number(existing?.links ?? 0),
        attemptsBefore: Number(existing?.attempts ?? 0),
        stepupsBefore: Number(existing?.stepups ?? 0),
        legacyUsersWithUuid: Number(legacy?.legacy ?? 0),
      };
      const auditId = crypto.randomUUID();
      const eventId = crypto.randomUUID();
      await tx`
        INSERT INTO audit_log
          (id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, metadata)
        VALUES
          (${auditId}, 'SYSTEM', NULL, ${AUDIT_ACTION}, 'user', NULL, 'SUCCESS', NULL, ${tx.json(metadata)})
      `;
      await tx`
        INSERT INTO system_events
          (id, type, actor_type, actor_id, target_type, target_id, request_id, payload)
        VALUES
          (${eventId}, ${SYSTEM_EVENT_TYPE}, 'SYSTEM', NULL, 'user', NULL, NULL, ${tx.json(metadata)})
      `;
      const [remaining] = await tx`
        SELECT
          (SELECT count(*)::int FROM minecraft_account_links) AS links,
          (SELECT count(*)::int FROM minecraft_link_attempts) AS attempts,
          (SELECT count(*)::int FROM minecraft_link_stepups) AS stepups
      `;
      return {
        ok: true,
        auditId,
        eventId,
        database: check.database,
        actorRole: check.role,
        ...metadata,
        remaining: {
          links: Number(remaining?.links ?? 0),
          attempts: Number(remaining?.attempts ?? 0),
          stepups: Number(remaining?.stepups ?? 0),
        },
      };
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    if (error instanceof RebaselineError) fail(error.message);
    const code =
      error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : 'unknown';
    const constraint =
      error !== null &&
      typeof error === 'object' &&
      typeof error.constraint === 'string' &&
      /^[a-z0-9_]+$/u.test(error.constraint)
        ? `, constraint ${error.constraint}`
        : '';
    fail(`rebaseline failed and rolled back (code ${code}${constraint})`);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
};

main().catch((error) => {
  if (error instanceof RebaselineError) fail(error.message);
  fail('rebaseline failed');
});
