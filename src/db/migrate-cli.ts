import path from 'node:path';
import { Logger } from '@nestjs/common';
import { runProductionMigrations } from './migrate';
import {
  applyRuntimeGrants,
  assertOwnership,
  parseDistinctRoleUrls,
  provisionDatabaseRoles,
  staticConfigurationMessages,
} from './roles';

const isTrimmedNonEmptyString = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0 && value === value.trim();

const migrateStaticConfigurationMessages: readonly string[] = [
  ...staticConfigurationMessages,
  'Missing required MIGRATION_DATABASE_URL',
  'Missing required DATABASE_URL',
  'Invalid admin database URL',
];

const requireEnvUrl = (name: string): string => {
  const value = process.env[name];
  if (!isTrimmedNonEmptyString(value)) {
    throw new Error(`Missing required ${name}`);
  }
  return value;
};

const optionalAdminUrl = (): string | undefined => {
  const raw = process.env.ADMIN_DATABASE_URL;
  if (raw === undefined || raw === '') return undefined;
  if (!isTrimmedNonEmptyString(raw)) {
    throw new Error('Invalid admin database URL');
  }
  return raw;
};

async function main(): Promise<void> {
  try {
    const migrationUrl = requireEnvUrl('MIGRATION_DATABASE_URL');
    const appUrl = requireEnvUrl('DATABASE_URL');
    const { owner, app } = parseDistinctRoleUrls(migrationUrl, appUrl);
    const adminUrl = optionalAdminUrl();

    if (adminUrl !== undefined) {
      const result = await provisionDatabaseRoles({
        adminUrl,
        ownerUrl: migrationUrl,
        appUrl,
      });
      if (result.changed) {
        Logger.log(
          `Roles provisioned (owner=${owner.role}, app=${app.role}, ` +
            `reassigned=${result.reassignedRelations} relations, ` +
            `${result.reassignedTypes} types, ${result.reassignedFunctions} functions)`,
          'Migrate',
        );
      } else {
        Logger.log('Roles already provisioned', 'Migrate');
      }
    } else {
      await assertOwnership(migrationUrl);
    }

    await runProductionMigrations(migrationUrl, path.resolve(process.cwd(), 'drizzle'));
    await applyRuntimeGrants(migrationUrl, { appRole: app.role });
    Logger.log('Database migrations complete', 'Migrate');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    Logger.error(
      migrateStaticConfigurationMessages.includes(message) ? message : 'Database migration failed',
      'Migrate',
    );
    process.exitCode = 1;
    return;
  }
}

void main();
