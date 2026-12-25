#!/usr/bin/env node
// Operator maintenance path for notifications while SMTP (or the whole feature)
// is disabled: bounded expiry/reap-only SQL, never claims, prepares, intents,
// connects or sends. Requires DATABASE_URL and applies the same migration
// version as the backend image that ships it.
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error(JSON.stringify({ error: 'DATABASE_URL is required' }));
  process.exit(1);
}

const BATCH = 200;
const sql = postgres(url, { max: 1 });

const run = async () => {
  const results = {};
  try {
    results.requeuedClaims = await sql`
      UPDATE notification_deliveries
      SET state = 'QUEUED', owner = NULL, lease_expires_at = NULL, ready_at = clock_timestamp(),
          safe_reason = 'lease_expired', updated_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state = 'CLAIMED' AND lease_expires_at <= clock_timestamp()
          AND attempt_count < 3 AND expires_at > clock_timestamp()
        LIMIT ${BATCH}
      )
    `;
    results.expiredClaims = await sql`
      UPDATE notification_deliveries
      SET state = 'EXPIRED', safe_reason = 'lease_expired', finished_at = clock_timestamp(),
          owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state = 'CLAIMED' AND lease_expires_at <= clock_timestamp()
        LIMIT ${BATCH}
      )
    `;
    results.ambiguousIntents = await sql`
      UPDATE notification_deliveries
      SET state = 'UNKNOWN', safe_reason = 'lease_expired', finished_at = clock_timestamp(),
          owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state = 'INTENT' AND lease_expires_at <= clock_timestamp()
        LIMIT ${BATCH}
      )
    `;
    results.expiredPending = await sql`
      UPDATE notification_deliveries
      SET state = 'EXPIRED', safe_reason = 'expired', finished_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state IN ('QUEUED','RETRY_WAIT') AND expires_at <= clock_timestamp()
        LIMIT ${BATCH}
      )
    `;
    results.detached = await sql`
      UPDATE notification_deliveries
      SET state = 'SUPPRESSED', safe_reason = 'detached', finished_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state IN ('QUEUED','RETRY_WAIT')
          AND ((target_kind = 'NOTIFICATION' AND inbox_id IS NULL)
            OR (target_kind = 'VERIFICATION' AND challenge_id IS NULL))
        LIMIT ${BATCH}
      )
    `;
    results.closedChallenges = await sql`
      UPDATE notification_email_challenges
      SET closed_at = clock_timestamp()
      WHERE id IN (
        SELECT id FROM notification_email_challenges
        WHERE closed_at IS NULL AND expires_at <= clock_timestamp()
        LIMIT ${BATCH}
      )
    `;
    results.purgedDeliveries = await sql`
      DELETE FROM notification_deliveries
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE state NOT IN ('QUEUED','RETRY_WAIT','CLAIMED','INTENT')
          AND created_at < clock_timestamp() - interval '1209600 seconds'
        LIMIT ${BATCH}
      )
    `;
    results.purgedChallenges = await sql`
      DELETE FROM notification_email_challenges
      WHERE id IN (
        SELECT id FROM notification_email_challenges
        WHERE closed_at IS NOT NULL
          AND expires_at < clock_timestamp() - interval '86400 seconds'
        LIMIT ${BATCH}
      )
    `;
    results.purgedBuckets = await sql`
      DELETE FROM notification_rate_buckets
      WHERE bucket_key IN (
        SELECT bucket_key FROM notification_rate_buckets
        WHERE expires_at < clock_timestamp() - interval '3600 seconds'
        LIMIT ${BATCH}
      )
    `;
    results.purgedContacts = await sql`
      DELETE FROM notification_email_contacts
      WHERE user_id IN (
        SELECT user_id FROM notification_email_contacts
        WHERE expires_at < clock_timestamp() - interval '86400 seconds'
        LIMIT ${BATCH}
      )
    `;
    console.log(
      JSON.stringify({
        ok: true,
        counts: Object.fromEntries(Object.entries(results).map(([key, value]) => [key, value.count])),
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'unknown' }),
    );
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
};

await run();
