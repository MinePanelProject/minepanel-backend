'use strict';

// Jest testEnvironment: every e2e suite gets its own database cloned from the migrated
// template (`CREATE DATABASE ... TEMPLATE`) and dropped again in teardown.
// TEST_DATABASE_URL is rewritten per suite; the rest of the environment (including the
// ambient DATABASE_URL / NODE_ENV gate) is the launch value jest snapshots into each suite.

const { TestEnvironment } = require('jest-environment-node');
const iso = require('../support/db-isolation.cjs');

const LAUNCH_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const LAUNCH_DATABASE_URL = process.env.DATABASE_URL;
const LAUNCH_NODE_ENV = process.env.NODE_ENV;

class SuiteDatabaseEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this.baseUrl = undefined;
    this.suiteDatabase = undefined;
    this.suitePath = context.testPath;
  }

  async setup() {
    await super.setup();
    this.baseUrl = iso.assertSafeTestDatabaseUrl(
      LAUNCH_TEST_DATABASE_URL,
      LAUNCH_DATABASE_URL,
      LAUNCH_NODE_ENV,
    );
    const suiteDatabase = iso.suiteDatabaseName(this.baseUrl, this.suitePath);
    await iso.createSuiteDatabase(this.baseUrl, suiteDatabase);
    this.suiteDatabase = suiteDatabase;

    // jest-environment-node snapshots process.env into each sandbox at construction, so the
    // suite override must be written to the sandbox copy the tests actually read.
    this.global.process.env.TEST_DATABASE_URL = iso.withDatabaseName(this.baseUrl, suiteDatabase);

    iso.recordIsolationEvent({
      phase: 'suite-create',
      suite: suiteDatabase,
      testPath: this.suitePath,
    });
  }

  async teardown() {
    try {
      if (this.baseUrl !== undefined && this.suiteDatabase !== undefined) {
        await iso.dropSuiteDatabase(this.baseUrl, this.suiteDatabase);
        iso.recordIsolationEvent({ phase: 'suite-drop', suite: this.suiteDatabase });
      }
    } finally {
      await super.teardown();
    }
  }
}

module.exports = SuiteDatabaseEnvironment;
