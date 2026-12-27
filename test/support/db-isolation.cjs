'use strict';

// Per-suite e2e database isolation helpers.
// Shared by the Jest globalSetup, globalTeardown and the CJS testEnvironment.
// Mirrors the `test/test-database.ts` contract: loopback-only TEST_DATABASE_URL that never
// targets DATABASE_URL and never runs under NODE_ENV=production.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const postgres = require('postgres');
const { drizzle } = require('drizzle-orm/postgres-js');
const { migrate } = require('drizzle-orm/postgres-js/migrator');

const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/u;
const IDENTIFIER_LIMIT_BYTES = 63;
// leaves room for the longest suffix: "__suite_" + 12 hex chars (8 + 12 = 20 bytes)
const IDENTIFIER_PREFIX_LIMIT_BYTES = 43;

const canonicalDatabaseTarget = (value) => {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('database URL must be parseable');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('database URL must use postgres: or postgresql:');
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''));
  if (database.length === 0) throw new Error('database URL must include a database name');

  let host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (host.length === 0) throw new Error('database URL must include a host');
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === 'localhost' || host === '::1' || LOOPBACK_IPV4.test(host)) {
    host = '127.0.0.1';
  }

  return `${host}:${parsed.port || '5432'}/${database}`;
};

const assertSafeTestDatabaseUrl = (testUrl, ambientUrl, nodeEnv) => {
  if (nodeEnv === 'production') {
    throw new Error('refusing to run database integration tests in production');
  }

  if (typeof testUrl !== 'string' || testUrl.length === 0) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  const testTarget = canonicalDatabaseTarget(testUrl);

  // suites clone and drop databases on the test server: only a loopback target is acceptable
  if (!testTarget.startsWith('127.0.0.1:')) {
    throw new Error('TEST_DATABASE_URL must target a loopback host (localhost/127.0.0.1)');
  }

  if (typeof ambientUrl === 'string' && ambientUrl.length > 0) {
    if (testTarget === canonicalDatabaseTarget(ambientUrl)) {
      throw new Error('TEST_DATABASE_URL must not target DATABASE_URL');
    }
  }

  return testUrl;
};

const databaseNameFromUrl = (url) => decodeURIComponent(new URL(url).pathname.replace(/^\//u, ''));

const identifierPrefix = (url) => {
  const base = databaseNameFromUrl(url).replace(/[^A-Za-z0-9_]/gu, '_');
  if (Buffer.byteLength(base) <= IDENTIFIER_PREFIX_LIMIT_BYTES) return base;
  const digest = crypto.createHash('sha1').update(base).digest('hex').slice(0, 8);
  const keep = IDENTIFIER_PREFIX_LIMIT_BYTES - 1 - digest.length;
  return `${base.slice(0, keep)}_${digest}`;
};

// deterministic names: a crashed run is cleaned up by the next globalSetup sweep
const templateDatabaseName = (url) => `${identifierPrefix(url)}__template`;
const suiteDatabaseStem = (url) => `${identifierPrefix(url)}__suite_`;
const suiteDatabaseName = (url, testPath) => {
  const digest = crypto
    .createHash('sha1')
    .update(path.resolve(testPath))
    .digest('hex')
    .slice(0, 12);
  const name = `${suiteDatabaseStem(url)}${digest}`;
  if (Buffer.byteLength(name) > IDENTIFIER_LIMIT_BYTES) {
    throw new Error(`suite database name exceeds ${IDENTIFIER_LIMIT_BYTES} bytes: ${name}`);
  }
  return name;
};

const withDatabaseName = (url, name) => {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(name)}`;
  return parsed.toString();
};

const quoteIdentifier = (name) => `"${name.replaceAll('"', '""')}"`;

const connect = (url) =>
  postgres(url, {
    max: 1,
    connect_timeout: 10,
    onnotice: () => undefined,
  });

const closeConnection = async (sql) => {
  try {
    await sql.end({ timeout: 5 });
  } catch {
    // best-effort close: the process must not keep the pool alive
  }
};

const runAsAdmin = async (baseUrl, work) => {
  const sql = connect(baseUrl);
  try {
    return await work(sql);
  } finally {
    await closeConnection(sql);
  }
};

const recreateTemplateDatabase = async (baseUrl, migrationsFolder) => {
  const template = templateDatabaseName(baseUrl);
  await runAsAdmin(baseUrl, async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(template)} WITH (FORCE)`);
    await sql.unsafe(`CREATE DATABASE ${quoteIdentifier(template)}`);
  });

  const templateSql = connect(withDatabaseName(baseUrl, template));
  try {
    await migrate(drizzle(templateSql), { migrationsFolder });
    const rows = await templateSql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
    const applied = Number(rows[0]?.count);
    if (!Number.isInteger(applied) || applied <= 0) {
      throw new Error(`template database ${template} has no applied migrations`);
    }
    return { template, migrations: applied };
  } finally {
    await closeConnection(templateSql);
  }
};

const listSuiteDatabases = async (baseUrl) => {
  const stem = suiteDatabaseStem(baseUrl);
  return runAsAdmin(baseUrl, async (sql) => {
    const rows =
      await sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${stem}) ORDER BY datname`;
    return rows.map((row) => row.datname);
  });
};

const sweepSuiteDatabases = async (baseUrl) => {
  const leftovers = await listSuiteDatabases(baseUrl);
  if (leftovers.length === 0) return [];
  await runAsAdmin(baseUrl, async (sql) => {
    for (const name of leftovers) {
      await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
    }
  });
  return leftovers;
};

const createSuiteDatabase = async (baseUrl, suiteDb) => {
  const template = templateDatabaseName(baseUrl);
  await runAsAdmin(baseUrl, async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(suiteDb)} WITH (FORCE)`);
    await sql.unsafe(
      `CREATE DATABASE ${quoteIdentifier(suiteDb)} TEMPLATE ${quoteIdentifier(template)}`,
    );
  });
};

const dropSuiteDatabase = async (baseUrl, suiteDb) => {
  await runAsAdmin(baseUrl, async (sql) => {
    const present = await sql`SELECT 1 FROM pg_database WHERE datname = ${suiteDb}`;
    if (present.length === 0) {
      throw new Error(`suite database ${suiteDb} disappeared before teardown`);
    }
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(suiteDb)} WITH (FORCE)`);
    const remaining = await sql`SELECT 1 FROM pg_database WHERE datname = ${suiteDb}`;
    if (remaining.length > 0) {
      throw new Error(`suite database ${suiteDb} still present after drop`);
    }
  });
};

const dropTemplateDatabase = async (baseUrl) => {
  const template = templateDatabaseName(baseUrl);
  await runAsAdmin(baseUrl, async (sql) => {
    await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(template)} WITH (FORCE)`);
    const remaining = await sql`SELECT 1 FROM pg_database WHERE datname = ${template}`;
    if (remaining.length > 0) {
      throw new Error(`template database ${template} still present after drop`);
    }
  });
};

const recordIsolationEvent = (entry) => {
  const target = process.env.E2E_DB_ISOLATION_LOG;
  if (typeof target !== 'string' || target.length === 0) return;
  fs.appendFileSync(
    target,
    `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
  );
};

module.exports = {
  assertSafeTestDatabaseUrl,
  canonicalDatabaseTarget,
  closeConnection,
  createSuiteDatabase,
  databaseNameFromUrl,
  dropSuiteDatabase,
  dropTemplateDatabase,
  listSuiteDatabases,
  quoteIdentifier,
  recordIsolationEvent,
  recreateTemplateDatabase,
  suiteDatabaseName,
  sweepSuiteDatabases,
  templateDatabaseName,
  withDatabaseName,
};
