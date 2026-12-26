#!/usr/bin/env bun

// Normal CI/release build gate for the sealed-enrollment build seam (B2.1).
// The tracked generated module and its compiled dist module must both be the
// exact recorded empty frozen placeholder, the loaded export must be an empty
// frozen array with no extra exports, and the loaded application registry must
// be empty with no production factory export. Stale/untracked/mutated source
// or dist files fail closed.

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RECORDED_SOURCE_SHA256 =
  'c16300ce9d9e1e01b7f9ecf0a4fe28953fac8255f681a371023db338155e96ed';
const RECORDED_DIST_SHA256 =
  '8b20b493c6d9736dfa6cbcf05331c864e62502478fe7b4d01f37756fcaedf67c';
const SCHEMA_TAG = 'minepanel.sealed-enrollment.generated.v1';
const SOURCE_RELATIVE = 'src/player-management/evidence/sealed-enrollment.generated.ts';
const DIST_RELATIVE = 'dist/src/player-management/evidence/sealed-enrollment.generated.js';
const REGISTRY_RELATIVE = 'src/player-management/evidence/sealed-enrollment.ts';
const EXPECTED_EXPORTS = ['SEALED_ENROLLMENT_GENERATED_SCHEMA', 'SEALED_ENROLLMENT_INPUTS'];
const EXPECTED_REGISTRY_EXPORTS = [
  'SEALED_ENROLLMENT_GENERATED_MODULE_SCHEMA',
  'SEALED_ENROLLMENT_REGISTRY',
  'SEALED_ENROLLMENT_SCHEMA_V1',
  'captureSealedEnrollment',
  'findSealedEnrollmentHandlesForTarget',
  'isSealedEnrollmentRegistryEmpty',
  'listSealedEnrollmentHandles',
  'parseSealedEnrollmentInputV1',
  'readSealedEnrollment',
  'sameSealedEnrollmentCapture',
  'sealedEnrollmentHandleCount',
  'validateSealedEnrollmentCapture',
];
const FACTORY_LIKE_EXPORT =
  /(?:create|build|mint|make|new|construct|forge|spawn|produce|instantiate|hydrate|load|factory).*(?:enrollment|registry)|(?:enrollment|registry).*(?:factory|creator|builder|constructor|mint|create|build|make)|forTests|forTest/iu;
const ALLOWED_BUILD_CONTEXT_SEALED_FILES = new Set([
  'scripts/check-sealed-enrollment-build.mjs',
  'scripts/generate-sealed-enrollment.mjs',
  'src/player-management/evidence/sealed-enrollment.generated.ts',
  'src/player-management/evidence/sealed-enrollment.ts',
  'src/player-management/evidence/sealed-enrollment.spec.ts',
  'dist/src/player-management/evidence/sealed-enrollment.generated.js',
  'dist/src/player-management/evidence/sealed-enrollment.generated.js.map',
  'dist/src/player-management/evidence/sealed-enrollment.generated.d.ts',
  'dist/src/player-management/evidence/sealed-enrollment.js',
  'dist/src/player-management/evidence/sealed-enrollment.js.map',
  'dist/src/player-management/evidence/sealed-enrollment.d.ts',
]);
const SKIPPED_BUILD_CONTEXT_DIRECTORIES = new Set(['.git', 'node_modules']);

const fail = (message) => {
  process.stderr.write(`sealed-enrollment gate failed: ${message}\n`);
  process.exit(1);
};

const parseArgs = (argv) => {
  let root = path.resolve(import.meta.dirname, '..');
  let requireDist = false;
  let dockerBuildContext = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const next = argv[index + 1];
      if (next === undefined || next.length === 0) fail('--root requires a path');
      root = path.resolve(next);
      index += 1;
    } else if (arg === '--require-dist') {
      requireDist = true;
    } else if (arg === '--docker-build-context') {
      dockerBuildContext = true;
    } else {
      fail(`unexpected argument: ${arg}`);
    }
  }
  return { root, requireDist, dockerBuildContext };
};

const sha256File = (filePath) => {
  const content = readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
};

const assertGeneratedNamespace = (moduleNamespace, label) => {
  const keys = Object.keys(moduleNamespace).sort();
  if (
    keys.length !== EXPECTED_EXPORTS.length ||
    !EXPECTED_EXPORTS.every((name) => keys.includes(name))
  ) {
    fail(`${label} module exports unexpected keys (expected exactly the schema and inputs)`);
  }
  if (moduleNamespace.SEALED_ENROLLMENT_GENERATED_SCHEMA !== SCHEMA_TAG) {
    fail(`${label} module has wrong schema tag`);
  }
  const inputs = moduleNamespace.SEALED_ENROLLMENT_INPUTS;
  if (!Array.isArray(inputs)) fail(`${label} module inputs export is not an array`);
  if (inputs.length !== 0) fail(`${label} module inputs export is not empty`);
  if (!Object.isFrozen(inputs)) fail(`${label} module inputs export is not frozen`);
};

const runGit = (root, args) => {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.error !== undefined) {
    fail('git executable unavailable for sealed-enrollment working-tree check');
  }
  return result;
};

const assertWorkingTreeClean = (root) => {
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    fail('sealed-enrollment gate requires a git working tree');
  }
  const tracked = runGit(root, ['ls-files', '--error-unmatch', '--', SOURCE_RELATIVE]);
  if (tracked.status !== 0) {
    fail('generated sealed-enrollment source is not tracked by git');
  }
  const status = runGit(root, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--',
    SOURCE_RELATIVE,
  ]);
  if (status.status !== 0) fail('git status check failed for generated source');
  if (status.stdout.trim().length > 0) {
    fail('generated sealed-enrollment source is modified, staged or untracked in the working tree');
  }
  const others = runGit(root, ['ls-files', '--others', '--exclude-standard']);
  if (others.status !== 0) fail('git untracked-file check failed');
  const suspicious = others.stdout
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .filter((entry) => path.basename(entry).includes('sealed-enrollment'));
  if (suspicious.length > 0) {
    fail('untracked sealed-enrollment canary or stale file present in the working tree');
  }
};

const isInsideGitWorkingTree = (root) => {
  const probe = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
  });
  return probe.error === undefined && probe.status === 0 && probe.stdout.trim() === 'true';
};

const assertNoStraySealedEnrollmentFiles = (root) => {
  const violations = [];
  const visit = (relativeDir) => {
    const absoluteDir = relativeDir === '' ? root : path.join(root, relativeDir);
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      fail(`docker build context scan could not read ${relativeDir || '.'}`);
    }
    for (const entry of entries) {
      if (SKIPPED_BUILD_CONTEXT_DIRECTORIES.has(entry.name)) continue;
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      const suspiciousName = entry.name.toLowerCase().includes('sealed-enrollment');
      if (entry.isDirectory()) {
        if (suspiciousName) {
          violations.push(`${relativePath}/`);
          continue;
        }
        visit(relativePath);
      } else if (entry.isFile()) {
        if (suspiciousName && !ALLOWED_BUILD_CONTEXT_SEALED_FILES.has(relativePath)) {
          violations.push(relativePath);
        }
      } else if (suspiciousName) {
        violations.push(relativePath);
      }
    }
  };
  visit('');
  if (violations.length > 0) {
    fail(`stray sealed-enrollment file(s) in Docker build context: ${violations.sort().join(', ')}`);
  }
};

// Docker build contexts intentionally exclude .git (see .dockerignore); the exact
// source/dist hashes, loaded export/registry surface and a fail-closed scan of the
// copied context replace the working-tree cleanliness check there. Normal local/CI
// builds keep the strict git working-tree gate.
const assertDockerBuildContext = (root) => {
  if (existsSync(path.join(root, '.git'))) {
    fail('--docker-build-context requires a build context without .git metadata');
  }
  if (isInsideGitWorkingTree(root)) {
    fail(
      '--docker-build-context requires a build context without a git working tree; use the strict working-tree gate',
    );
  }
  assertNoStraySealedEnrollmentFiles(root);
};

const assertSource = async (root) => {
  const sourcePath = path.join(root, SOURCE_RELATIVE);
  if (!existsSync(sourcePath)) fail('missing sealed-enrollment source module');
  let namespace;
  try {
    namespace = await import(pathToFileURL(sourcePath).href);
  } catch {
    fail('source sealed-enrollment module could not be loaded');
  }
  assertGeneratedNamespace(namespace, 'source');
  if (sha256File(sourcePath) !== RECORDED_SOURCE_SHA256) {
    fail('source module sha256 does not match the recorded normal empty module hash');
  }
};

const assertDist = (root, requireDist) => {
  const distPath = path.join(root, DIST_RELATIVE);
  if (!existsSync(distPath)) {
    if (requireDist) fail('missing compiled dist sealed-enrollment module');
    return false;
  }
  const require = createRequire(import.meta.url);
  let loaded;
  try {
    loaded = require(distPath);
  } catch {
    fail('compiled dist sealed-enrollment module could not be loaded');
  }
  assertGeneratedNamespace(loaded, 'dist');
  if (sha256File(distPath) !== RECORDED_DIST_SHA256) {
    fail('dist module sha256 does not match the recorded normal empty module hash');
  }
  return true;
};

const assertRegistryEmpty = async (root) => {
  const registryPath = path.join(root, REGISTRY_RELATIVE);
  if (!existsSync(registryPath)) fail('missing sealed-enrollment registry module');
  let loaded;
  try {
    loaded = await import(pathToFileURL(registryPath).href);
  } catch {
    fail('sealed-enrollment registry module could not be loaded');
  }
  const registryExports = Object.keys(loaded).sort();
  const factoryExports = registryExports.filter((name) => FACTORY_LIKE_EXPORT.test(name));
  if (factoryExports.length > 0) {
    fail(`production sealed-enrollment module exports a registry factory: ${factoryExports.join(', ')}`);
  }
  const unexpectedExports = registryExports.filter(
    (name) => !EXPECTED_REGISTRY_EXPORTS.includes(name),
  );
  if (unexpectedExports.length > 0) {
    fail(
      `production sealed-enrollment module exports unexpected symbols: ${unexpectedExports.join(', ')}`,
    );
  }
  const missingExports = EXPECTED_REGISTRY_EXPORTS.filter(
    (name) => !registryExports.includes(name),
  );
  if (missingExports.length > 0) {
    fail(
      `production sealed-enrollment module is missing expected exports: ${missingExports.join(', ')}`,
    );
  }
  if (
    typeof loaded.isSealedEnrollmentRegistryEmpty !== 'function' ||
    typeof loaded.sealedEnrollmentHandleCount !== 'function' ||
    typeof loaded.listSealedEnrollmentHandles !== 'function' ||
    typeof loaded.readSealedEnrollment !== 'function'
  ) {
    fail('sealed-enrollment registry module is missing expected empty-registry checks');
  }
  const registry = loaded.SEALED_ENROLLMENT_REGISTRY;
  if (registry === undefined || !Object.isFrozen(registry)) {
    fail('application sealed-enrollment registry is missing or not frozen');
  }
  if (loaded.isSealedEnrollmentRegistryEmpty(registry) !== true) {
    fail('application sealed-enrollment registry is not empty');
  }
  if (loaded.sealedEnrollmentHandleCount(registry) !== 0) {
    fail('application sealed-enrollment registry exposes handles');
  }
  const handles = loaded.listSealedEnrollmentHandles(registry);
  if (!Array.isArray(handles) || handles.length !== 0 || !Object.isFrozen(handles)) {
    fail('application sealed-enrollment handle list is not empty/frozen');
  }
  if (loaded.readSealedEnrollment(registry, { kind: 'sealed-enrollment-handle-v1' }) !== null) {
    fail('application sealed-enrollment registry resolves a forged handle');
  }
};

const main = async () => {
  const { root, requireDist, dockerBuildContext } = parseArgs(process.argv.slice(2));
  const realRoot = existsSync(root) ? realpathSync(root) : root;
  await assertSource(realRoot);
  const hasDist = assertDist(realRoot, requireDist);
  await assertRegistryEmpty(realRoot);
  if (dockerBuildContext) {
    assertDockerBuildContext(realRoot);
  } else {
    assertWorkingTreeClean(realRoot);
  }

  process.stdout.write(`sealed-enrollment source ok sha256=${RECORDED_SOURCE_SHA256}\n`);
  if (hasDist) {
    process.stdout.write(`sealed-enrollment dist ok sha256=${RECORDED_DIST_SHA256}\n`);
  } else {
    process.stdout.write('sealed-enrollment dist module not built yet\n');
  }
  if (dockerBuildContext) {
    process.stdout.write('docker build context sealed-enrollment gate satisfied\n');
  } else {
    process.stdout.write('normal sealed-enrollment build gate satisfied\n');
  }
};

main().catch(() => fail('unexpected verification error'));
