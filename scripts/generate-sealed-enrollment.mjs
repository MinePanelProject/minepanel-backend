#!/usr/bin/env bun

// Reviewed private canary overlay generator for the single tracked
// sealed-enrollment module (B2.1). Never run by normal CI: it requires an
// explicit external reviewed JSON input file, rejects CI execution and only
// writes the one generated module. It prints only non-secret hashes.

import crypto from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outputPath = path.join(
  root,
  'src/player-management/evidence/sealed-enrollment.generated.ts',
);
const SCHEMA = 'minepanel.sealed-enrollment.v1';
const PROFILE_SCHEMA = 'minepanel.player-read-profile.v2';
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const INPUT_KEYS = [
  'schema',
  'enrollmentId',
  'enrollmentRevision',
  'approvedAtEpochMs',
  'expiresAtEpochMs',
  'serverId',
  'containerId',
  'startedAt',
  'imageId',
  'runtimeConfigDigest',
  'profileConfigDigest',
  'profileRevision',
  'startupEnvelopeDigest',
  'artifactRuntimeIdentity',
  'provider',
  'gameVersion',
  'platform',
  'onlineMode',
  'portableProfile',
  'operations',
];
const PROFILE_KEYS = [
  'provider',
  'gameVersion',
  'platform',
  'onlineMode',
  'whiteList',
  'enforceWhitelist',
  'producerLocale',
  'launcherLocale',
  'enableRcon',
  'rconClientHost',
  'rconClientPort',
  'rconExposure',
  'launchPolicy',
  'extensionsPolicy',
  'namePolicy',
  'whitelistSourcePolicy',
  'overridePolicy',
];
const FORBIDDEN_SECRET_KEY =
  /^(?:rconPassword|rcon_password|rconPass|env|environment|rawEnv|secret|password|pass|token|accessToken|refreshToken|credential|credentials|cookie|apiKey|privateKey|key)$/iu;
const HEX64 = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const IMAGE = /^sha256:[0-9a-f]{64}$/u;
const STARTED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/u;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;
const ENROLLMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;

const fail = (message) => {
  process.stderr.write(`generate-sealed-enrollment: ${message}\n`);
  process.exit(1);
};

// Standard CI semantics: explicit true or 1 (case-insensitive, trimmed).
const isCiEnvironment = (value) => {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
};

// True only when `target` is the same path or a descendant of `root`.
const isPathContained = (root, target) => {
  const relative = path.relative(root, target);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

const parseArgs = (argv) => {
  let input;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--input') {
      input = argv[index + 1];
      index += 1;
    } else {
      fail(`unexpected argument: ${arg}`);
    }
  }
  if (input === undefined || input.length === 0) fail('--input <reviewed-json> is required');
  return { inputPath: path.resolve(input) };
};

const hasForbiddenKey = (value, depth = 0) => {
  if (depth > 4) return true;
  if (Array.isArray(value)) return value.some((entry) => hasForbiddenKey(entry, depth + 1));
  if (typeof value !== 'object' || value === null) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEY.test(key)) return true;
    if (hasForbiddenKey(entry, depth + 1)) return true;
  }
  return false;
};

const exactKeys = (value, keys) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

const validateProfile = (profile) => {
  if (!exactKeys(profile, PROFILE_KEYS)) fail('portableProfile has wrong keys');
  if (
    profile.provider !== 'VANILLA' ||
    profile.gameVersion !== '1.21.1' ||
    profile.platform !== 'linux/arm64' ||
    typeof profile.onlineMode !== 'boolean' ||
    typeof profile.whiteList !== 'boolean' ||
    typeof profile.enforceWhitelist !== 'boolean' ||
    profile.producerLocale !== 'en_us' ||
    typeof profile.launcherLocale !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,32}$/u.test(profile.launcherLocale) ||
    profile.enableRcon !== true ||
    profile.rconClientHost !== '127.0.0.1' ||
    profile.rconClientPort !== 25575 ||
    profile.rconExposure !== 'unpublished' ||
    profile.launchPolicy !== 'managed-vanilla-v1' ||
    profile.extensionsPolicy !== 'vanilla-only-v1' ||
    profile.namePolicy !== 'raw-name-only-v1' ||
    profile.whitelistSourcePolicy !== 'fixed-local-no-sync-v1' ||
    profile.overridePolicy !== 'image-plus-managed-v1'
  ) {
    fail('portableProfile invalid');
  }
};

const projection = (profile) =>
  JSON.stringify([
    PROFILE_SCHEMA,
    profile.provider,
    profile.gameVersion,
    profile.platform,
    profile.onlineMode,
    profile.whiteList,
    profile.enforceWhitelist,
    profile.producerLocale,
    profile.launcherLocale,
    profile.enableRcon,
    profile.rconClientHost,
    profile.rconClientPort,
    profile.rconExposure,
    profile.launchPolicy,
    profile.extensionsPolicy,
    profile.namePolicy,
    profile.whitelistSourcePolicy,
    profile.overridePolicy,
  ]);

const validateInput = (value) => {
  if (!exactKeys(value, INPUT_KEYS)) fail('enrollment input has wrong keys');
  if (hasForbiddenKey(value)) fail('enrollment input contains a secret-bearing key');
  if (value.schema !== SCHEMA) fail('wrong schema');
  if (typeof value.enrollmentId !== 'string' || !ENROLLMENT_ID.test(value.enrollmentId)) {
    fail('invalid enrollmentId');
  }
  if (
    typeof value.enrollmentRevision !== 'string' ||
    !REVISION.test(value.enrollmentRevision)
  ) {
    fail('invalid enrollmentRevision');
  }
  if (
    !Number.isSafeInteger(value.approvedAtEpochMs) ||
    value.approvedAtEpochMs <= 0 ||
    !Number.isSafeInteger(value.expiresAtEpochMs) ||
    value.expiresAtEpochMs <= value.approvedAtEpochMs ||
    value.expiresAtEpochMs - value.approvedAtEpochMs > MAX_WINDOW_MS
  ) {
    fail('invalid enrollment window');
  }
  if (typeof value.serverId !== 'string' || !UUID.test(value.serverId)) fail('invalid serverId');
  if (typeof value.containerId !== 'string' || !HEX64.test(value.containerId)) {
    fail('invalid containerId');
  }
  if (typeof value.startedAt !== 'string' || !STARTED_AT.test(value.startedAt)) {
    fail('invalid startedAt');
  }
  if (typeof value.imageId !== 'string' || !IMAGE.test(value.imageId)) fail('invalid imageId');
  for (const digest of [
    value.runtimeConfigDigest,
    value.profileConfigDigest,
    value.startupEnvelopeDigest,
  ]) {
    if (typeof digest !== 'string' || !HEX64.test(digest)) fail('invalid digest');
  }
  if (typeof value.profileRevision !== 'string' || !REVISION.test(value.profileRevision)) {
    fail('invalid profileRevision');
  }
  if (
    typeof value.artifactRuntimeIdentity !== 'string' ||
    !RUNTIME_ID.test(value.artifactRuntimeIdentity)
  ) {
    fail('invalid artifactRuntimeIdentity');
  }
  if (
    value.provider !== 'VANILLA' ||
    value.gameVersion !== '1.21.1' ||
    value.platform !== 'linux/arm64' ||
    typeof value.onlineMode !== 'boolean'
  ) {
    fail('invalid provider/version/platform/mode');
  }
  validateProfile(value.portableProfile);
  if (value.portableProfile.onlineMode !== value.onlineMode) fail('onlineMode mismatch');
  const digest = crypto
    .createHash('sha256')
    .update(projection(value.portableProfile), 'utf8')
    .digest('hex');
  if (digest !== value.profileConfigDigest) fail('portable profile digest mismatch');
  if (!Array.isArray(value.operations) || value.operations.length === 0) {
    fail('operations must be nonempty');
  }
  if (value.operations.length > 2) fail('too many operations');
  const seen = new Set();
  for (const operation of value.operations) {
    if (!exactKeys(operation, ['operation', 'evidenceRevision'])) fail('invalid operation entry');
    if (operation.operation !== 'roster.list' && operation.operation !== 'whitelist.list') {
      fail('unsupported operation');
    }
    if (seen.has(operation.operation)) fail('duplicate operation');
    seen.add(operation.operation);
    if (typeof operation.evidenceRevision !== 'string' || !REVISION.test(operation.evidenceRevision)) {
      fail('invalid evidenceRevision');
    }
  }
  return value;
};

if (isCiEnvironment(process.env.CI)) fail('refusing to run the private canary overlay in CI');

const { inputPath } = parseArgs(process.argv.slice(2));
if (!existsSync(inputPath)) fail('input file not found');
const realInput = realpathSync(inputPath);
const realRoot = realpathSync(root);
if (
  isPathContained(root, inputPath) ||
  isPathContained(realRoot, realInput)
) {
  fail('reviewed input must live outside the repository/context');
}
const rawInput = readFileSync(realInput, 'utf8');
let parsedInput;
try {
  parsedInput = JSON.parse(rawInput);
} catch {
  fail('input is not valid JSON');
}
const validated = validateInput(parsedInput);
const inputSha256 = crypto.createHash('sha256').update(rawInput, 'utf8').digest('hex');
const canonicalJson = JSON.stringify(validated, null, 2);
const moduleText = [
  '// Generated sealed-enrollment canary overlay. Reviewed build-input only.',
  '// Normal CI/release builds must keep the tracked empty frozen placeholder.',
  `export const SEALED_ENROLLMENT_GENERATED_SCHEMA = 'minepanel.sealed-enrollment.generated.v1';`,
  '',
  `export const SEALED_ENROLLMENT_INPUTS: readonly unknown[] = Object.freeze([${canonicalJson}]);`,
  '',
].join('\n');
const moduleSha256 = crypto.createHash('sha256').update(moduleText, 'utf8').digest('hex');
writeFileSync(outputPath, moduleText, 'utf8');
process.stdout.write(
  JSON.stringify(
    {
      output: outputPath,
      expectedDist:
        'dist/src/player-management/evidence/sealed-enrollment.generated.js',
      inputSha256,
      moduleSha256,
      enrollmentCount: 1,
    },
    null,
    2,
  ) + '\n',
);
