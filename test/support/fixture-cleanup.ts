import { inArray } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../../src/db/schema';

type FixtureDatabase = PostgresJsDatabase<typeof schema>;

export interface FixtureRowIds {
  readonly serverIds?: readonly string[];
  readonly userIds?: readonly string[];
}

/**
 * Deletes e2e fixture rows in dependency order so foreign keys can never abort cleanup:
 * scheduler_runs -> scheduler_definitions -> servers -> users.
 *
 * `servers.owner_id -> users.id` has no ON DELETE cascade, so every server owned by a removed
 * user is deleted too, including servers a test created through the API and failed to track.
 * Deleting servers also cascades scheduler definitions/runs; the explicit deletes document the
 * order and keep the cleanup independent of cascade rules.
 */
export const deleteFixtureRows = async (db: FixtureDatabase, ids: FixtureRowIds): Promise<void> => {
  const serverIds = [...new Set(ids.serverIds ?? [])];
  const userIds = [...new Set(ids.userIds ?? [])];

  if (serverIds.length > 0) {
    await db.delete(schema.schedulerRuns).where(inArray(schema.schedulerRuns.serverId, serverIds));
    await db
      .delete(schema.schedulerDefinitions)
      .where(inArray(schema.schedulerDefinitions.serverId, serverIds));
    await db.delete(schema.servers).where(inArray(schema.servers.id, serverIds));
  }

  if (userIds.length > 0) {
    await db
      .delete(schema.schedulerRuns)
      .where(inArray(schema.schedulerRuns.authorityUserId, userIds));
    await db
      .delete(schema.schedulerDefinitions)
      .where(inArray(schema.schedulerDefinitions.createdBy, userIds));
    await db.delete(schema.servers).where(inArray(schema.servers.ownerId, userIds));
    await db.delete(schema.users).where(inArray(schema.users.id, userIds));
  }
};
