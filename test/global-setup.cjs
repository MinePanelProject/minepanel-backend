'use strict';

// Jest globalSetup: drops leftovers from crashed runs, then creates one migrated template
// database. Each suite clones it through test/environments/suite-db-environment.cjs.

const path = require('node:path');
const iso = require('./support/db-isolation.cjs');

module.exports = async (_globalConfig, projectConfig) => {
  const baseUrl = iso.assertSafeTestDatabaseUrl(
    process.env.TEST_DATABASE_URL,
    process.env.DATABASE_URL,
    process.env.NODE_ENV,
  );
  const migrationsFolder = path.resolve(projectConfig.rootDir, '..', 'drizzle');

  const swept = await iso.sweepSuiteDatabases(baseUrl);
  const result = await iso.recreateTemplateDatabase(baseUrl, migrationsFolder);

  iso.recordIsolationEvent({
    phase: 'global-setup',
    base: iso.canonicalDatabaseTarget(baseUrl),
    template: result.template,
    migrations: result.migrations,
    swept,
  });
};
