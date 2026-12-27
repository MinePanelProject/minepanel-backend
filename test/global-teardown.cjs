'use strict';

// Jest globalTeardown: fails the run when a per-suite database survived its teardown,
// then drops the migrated template database.

const iso = require('./support/db-isolation.cjs');

module.exports = async () => {
  const baseUrl = iso.assertSafeTestDatabaseUrl(
    process.env.TEST_DATABASE_URL,
    process.env.DATABASE_URL,
    process.env.NODE_ENV,
  );

  const leftovers = await iso.sweepSuiteDatabases(baseUrl);
  await iso.dropTemplateDatabase(baseUrl);

  iso.recordIsolationEvent({
    phase: 'global-teardown',
    base: iso.canonicalDatabaseTarget(baseUrl),
    leftoverSuites: leftovers,
  });

  if (leftovers.length > 0) {
    throw new Error(`per-suite test databases were not dropped: ${leftovers.join(', ')}`);
  }
};
