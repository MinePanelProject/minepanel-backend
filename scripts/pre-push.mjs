#!/usr/bin/env node

// Local pre-push validation for the MinePanel backend.
//
// The hook validates the exact commit objects Git is about to send (from the
// pre-push stdin ref lines), never the checked-out working tree. It
// materialises each tip commit in a temporary detached worktree, runs a fast
// gate (all fast contract/build/test checks, parallel typecheck/build where
// safe) and, for code changes, a real-PostgreSQL integration tier (fresh
// PostgreSQL 16 container, migrations, role smoke, relevant e2e specs, Rust
// checks when fs-helper changes). Docker lifecycle/backup smoke runs only on
// hosts with Docker memory-limit support; unsupported hosts record an explicit
// coverage gap instead of a silent skip or weakened assertion.
//
// Successful tier results are cached per immutable commit OID, tool versions,
// platform, validation-script hash and scope. Failures are never cached.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const VALIDATION_VERSION = 'minepanel-pre-push-v1';
const CACHE_SCHEMA_VERSION = 1;

const HOOK_IMPLEMENTATION_FILES = [
  '.githooks/pre-push',
  'scripts/pre-push.mjs',
  'scripts/install-git-hooks.mjs',
  'scripts/stop-smoke-child.mjs',
  'pipeline.adapter.json',
];

const DOCS_ROOT_FILES = [
  'README.md',
  'SPEC.md',
  'ARCHITECTURE.md',
  'ROADMAP.md',
  'DEVELOPMENT.md',
  'AGENTS.md',
  'roadmap.json',
  'LICENSE',
];

// Security paths are single-sourced from pipeline.adapter.json
// (`prepush_security_paths`): a second hand-maintained list here would be drift.
// `boundary_paths` is the critical-review list consumed by the gate harness.

const PINNED_MINECRAFT_IMAGE =
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const PG_IMAGE = 'postgres:16-alpine';

const TIMEOUTS = {
  git: 30_000,
  install: 180_000,
  contract: 60_000,
  testScripts: 120_000,
  antiSlop: 90_000,
  lint: 240_000,
  build: 240_000,
  sealed: 60_000,
  totp: 90_000,
  relatedUnit: 300_000,
  migration: 120_000,
  roleSmoke: 120_000,
  e2e: 1_200_000,
  rust: 1_200_000,
  dockerLifecycle: 1_200_000,
  backupSmoke: 600_000,
  docker: 60_000,
};

export class PrePushError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrePushError';
  }
}

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

export const isZeroOid = (oid) => /^0+$/u.test(oid);

export const isDocsPath = (relativePath) =>
  DOCS_ROOT_FILES.includes(relativePath) ||
  relativePath.startsWith('docs/') ||
  relativePath === '.github/FUNDING.yml' ||
  relativePath.startsWith('.vscode/');

export const isBackendClassPath = (relativePath) => {
  if (
    relativePath.startsWith('src/') ||
    relativePath.startsWith('test/') ||
    relativePath.startsWith('drizzle/') ||
    relativePath.startsWith('scripts/') ||
    relativePath.startsWith('tools/')
  ) {
    return true;
  }
  if (
    [
      'package.json',
      'bun.lock',
      'bun.lockb',
      'drizzle.config.ts',
      'oxlint.config.ts',
      'nest-cli.json',
      'biome.json',
      'biome.jsonc',
      '.env.example',
      '.dockerignore',
      'Caddyfile',
      'setup.sh',
      'setup-mac.sh',
      'setup.ps1',
    ].includes(relativePath)
  ) {
    return true;
  }
  if (/^(?:Dockerfile|docker-compose[^/]*\.ya?ml)$/u.test(relativePath)) return true;
  if (/^(?:tsconfig[^/]*\.json|jest[^/]*\.(?:js|json|ts|cjs|mjs)|\.oxlintrc[^/]*)$/u.test(relativePath)) {
    return true;
  }
  return false;
};

const isRustPath = (relativePath) => relativePath.startsWith('fs-helper/');

const isCiClassPath = (relativePath) =>
  relativePath.startsWith('.github/') || relativePath.startsWith('.githooks/');

const isSourceOrTestPath = (relativePath) =>
  relativePath.startsWith('src/') || relativePath.startsWith('test/');

export const isKnownPath = (relativePath) =>
  isDocsPath(relativePath) || isRustPath(relativePath) || isCiClassPath(relativePath) || isBackendClassPath(relativePath);

// Adapter path rules have exactly two shapes, matching the historical hook predicate:
// literal equality, or recursive prefix `dir/**` -> startsWith('dir/').
const compilePathRule = (rule) => {
  if (typeof rule !== 'string' || rule.length === 0 || rule.startsWith('/')) {
    throw new PrePushError(`invalid adapter path rule: ${JSON.stringify(rule)}`);
  }
  if (rule.endsWith('/**')) {
    const prefix = rule.slice(0, -2);
    if (prefix.length === 0 || /[*?]/u.test(prefix)) {
      throw new PrePushError(`invalid adapter prefix rule: ${JSON.stringify(rule)}`);
    }
    return (relativePath) => relativePath.startsWith(prefix);
  }
  if (/[*?]/u.test(rule)) {
    throw new PrePushError(`unsupported adapter path rule shape: ${JSON.stringify(rule)}`);
  }
  return (relativePath) => relativePath === rule;
};

export const matchesPathRule = (rule, relativePath) => compilePathRule(rule)(relativePath);

const loadAdapterPaths = (key) => {
  const adapterPath = fileURLToPath(new URL('../pipeline.adapter.json', import.meta.url));
  let raw;
  try {
    raw = fs.readFileSync(adapterPath, 'utf8');
  } catch (error) {
    throw new PrePushError(
      `${adapterPath}: unreadable adapter (checkout predates the pipeline adapter?): ${error.message}`,
    );
  }
  let adapter;
  try {
    adapter = JSON.parse(raw);
  } catch (error) {
    throw new PrePushError(
      `${adapterPath}: unreadable adapter (checkout predates the pipeline adapter?): ${error.message}`,
    );
  }
  const entries = adapter[key];
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
    throw new PrePushError(`${adapterPath}: ${key} must be an array of strings`);
  }
  return entries;
};

let securityMatchers = null;
const prepushSecurityMatchers = () =>
  (securityMatchers ??= loadAdapterPaths('prepush_security_paths').map(compilePathRule));

export const isSecurityPath = (relativePath) =>
  prepushSecurityMatchers().some((matcher) => matcher(relativePath));

export const isDbPath = (relativePath) =>
  relativePath.startsWith('drizzle/') ||
  relativePath.startsWith('src/db/') ||
  relativePath.startsWith('test/database-') ||
  relativePath === 'test/test-database.ts';

const isDockerConfigPath = (relativePath) =>
  relativePath === 'Dockerfile' ||
  relativePath === '.dockerignore' ||
  /^docker-compose[^/]*\.ya?ml$/u.test(relativePath) ||
  relativePath.startsWith('Caddyfile');

export const isDockerPath = (relativePath) =>
  isDockerConfigPath(relativePath) ||
  relativePath === 'scripts/docker-lifecycle-smoke.mjs' ||
  relativePath === 'scripts/backup-smoke.mjs' ||
  relativePath === 'scripts/stop-smoke-child.mjs' ||
  relativePath.startsWith('src/docker/');

const isContractInputPath = (relativePath) =>
  isDockerConfigPath(relativePath) ||
  relativePath === 'scripts/check-deployment-contract.mjs' ||
  relativePath === '.github/workflows/ci.yml';

const isToolingClassPath = (relativePath) =>
  isCiClassPath(relativePath) ||
  relativePath.startsWith('scripts/') ||
  relativePath.startsWith('tools/') ||
  relativePath === 'package.json' ||
  relativePath === 'bun.lock' ||
  relativePath === 'bun.lockb' ||
  relativePath === '.env.example' ||
  isDockerConfigPath(relativePath) ||
  relativePath === 'drizzle.config.ts' ||
  relativePath === 'oxlint.config.ts' ||
  relativePath === 'nest-cli.json' ||
  relativePath === 'biome.json' ||
  relativePath === 'biome.jsonc' ||
  /^(?:tsconfig[^/]*\.json|jest[^/]*\.(?:js|json|ts|cjs|mjs)|\.oxlintrc[^/]*|setup(?:-mac)?\.sh|setup\.ps1)$/u.test(
    relativePath,
  );

export const parsePrePushInput = (input) => {
  const refs = [];
  for (const rawLine of String(input).split('\n')) {
    const line = rawLine.replace(/\r$/u, '').trim();
    if (line.length === 0) continue;
    const fields = line.split(/\s+/u);
    if (fields.length !== 4) {
      throw new PrePushError(`malformed pre-push input line: expected 4 fields, got ${fields.length}`);
    }
    const [localRef, localOid, remoteRef, remoteOid] = fields;
    if (!localRef.startsWith('refs/') || !remoteRef.startsWith('refs/')) {
      throw new PrePushError(`malformed pre-push ref line: ${localRef} -> ${remoteRef}`);
    }
    for (const oid of [localOid, remoteOid]) {
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
        throw new PrePushError(`malformed object id in pre-push input line: ${oid}`);
      }
    }
    refs.push({ localRef, localOid, remoteRef, remoteOid });
  }
  return refs;
};

const gitEnv = (extraEnv = {}) => ({
  ...baseEnv(extraEnv),
  LC_ALL: 'C',
});

const defaultGit = (root, args, options = {}) =>
  spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: TIMEOUTS.git,
    maxBuffer: 8 * 1024 * 1024,
    env: gitEnv(options.extraEnv),
    ...options.spawnOptions,
  });

const peelCommit = (root, oid) => {
  const result = defaultGit(root, ['rev-parse', '--verify', '--quiet', `${oid}^{commit}`]);
  if (result.status !== 0) return null;
  const commit = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/u.test(commit) ? commit : null;
};

const changedPathsBetween = (root, fromOid, toOid, extraEnv) => {
  const result = defaultGit(root, ['diff', '--name-only', '--no-renames', '-z', fromOid, toOid], { extraEnv });
  if (result.status !== 0) return null;
  return result.stdout.split('\0').filter((entry) => entry.length > 0);
};

const mergeBaseFor = (root, tip, extraEnv) => {
  for (const ref of ['refs/remotes/origin/master', 'refs/heads/master', 'master']) {
    const result = defaultGit(root, ['merge-base', tip, ref], { extraEnv });
    if (result.status === 0 && result.stdout.trim().length > 0) return result.stdout.trim();
  }
  return null;
};

/**
 * Classify every outgoing ref from the actual stdin payload.
 * A docs fast path is only taken for a single existing branch update whose
 * whole diff is documentation and which does not target master; every other
 * case takes the full gate, and
 * unknown bases, tags, mixed pushes, unsupported refs, unknown path classes
 * and security-sensitive paths force the conservative full integration tier.
 */
export const classifyPush = ({ root, refs, extraEnv }) => {
  const deletions = refs.filter((ref) => isZeroOid(ref.localOid));
  const activeRefs = refs.filter((ref) => !isZeroOid(ref.localOid));
  if (activeRefs.length === 0) {
    return { deletions, validations: [] };
  }
  const mixed = activeRefs.length > 1;
  const byTip = new Map();
  for (const ref of activeRefs) {
    const tip = peelCommit(root, ref.localOid);
    if (tip === null) {
      throw new PrePushError(
        `cannot resolve ${ref.localOid} to a commit for ${ref.localRef}; refusing to skip validation`,
      );
    }
    const isTag = ref.localRef.startsWith('refs/tags/') || ref.remoteRef.startsWith('refs/tags/');
    const isBranchRef = ref.localRef.startsWith('refs/heads/') && ref.remoteRef.startsWith('refs/heads/');
    const isNewBranch = isBranchRef && isZeroOid(ref.remoteOid);
    const targetsMaster = ref.remoteRef === 'refs/heads/master';

    let changedPaths = null;
    let unknownBaseReason = null;
    if (isBranchRef && !isNewBranch) {
      changedPaths = changedPathsBetween(root, ref.remoteOid, tip, extraEnv);
      if (changedPaths === null) unknownBaseReason = 'remote base object unavailable';
    } else if (isNewBranch) {
      const base = mergeBaseFor(root, tip, extraEnv);
      if (base !== null) changedPaths = changedPathsBetween(root, base, tip, extraEnv);
      else unknownBaseReason = 'new branch without a merge-base against master';
    } else if (isTag) {
      unknownBaseReason = 'tag push';
    } else {
      unknownBaseReason = 'unsupported reference';
    }

    const changedKnown = changedPaths !== null;
    const security = changedKnown && changedPaths.some(isSecurityPath);
    const unknownPaths = changedKnown && changedPaths.some((entry) => !isKnownPath(entry));
    const reasons = [];
    if (mixed) reasons.push('mixed reference push');
    if (isTag) reasons.push('tag push');
    else if (!isBranchRef) reasons.push('unsupported reference');
    if (isNewBranch) reasons.push('new branch');
    if (!changedKnown) reasons.push(unknownBaseReason ?? 'unknown base');
    if (security) reasons.push('security-sensitive change');
    if (unknownPaths) reasons.push('unknown path class');
    if (targetsMaster) reasons.push('push targets master');

    const docsOnly =
      !mixed &&
      isBranchRef &&
      !isNewBranch &&
      !targetsMaster &&
      changedKnown &&
      changedPaths.every((entry) => isDocsPath(entry)) &&
      !security &&
      !unknownPaths;
    const tier = docsOnly ? 'docs' : 'full';
    const fullIntegration =
      isTag ||
      mixed ||
      !isBranchRef ||
      !changedKnown ||
      security ||
      unknownPaths ||
      targetsMaster;

    const existing = byTip.get(tip);
    const next = {
      tip,
      localRef: ref.localRef,
      remoteRef: ref.remoteRef,
      localOid: ref.localOid,
      remoteOid: ref.remoteOid,
      tier,
      changedPaths,
      changedKnown,
      security,
      fullIntegration,
      targetsMaster,
      isTag,
      isNewBranch,
      reasons,
    };
    if (existing === undefined) {
      byTip.set(tip, next);
    } else {
      existing.localRef = `${existing.localRef},${next.localRef}`;
      existing.remoteRef = `${existing.remoteRef},${next.remoteRef}`;
      existing.tier = 'full';
      existing.fullIntegration = existing.fullIntegration || next.fullIntegration || mixed;
      existing.security = existing.security || next.security;
      existing.targetsMaster = existing.targetsMaster || next.targetsMaster;
      existing.isTag = existing.isTag || next.isTag;
      existing.isNewBranch = existing.isNewBranch || next.isNewBranch;
      existing.reasons = [...new Set([...existing.reasons, ...next.reasons])];
      if (existing.changedPaths === null || next.changedPaths === null) {
        existing.changedPaths = null;
        existing.changedKnown = false;
      } else {
        existing.changedPaths = [...new Set([...existing.changedPaths, ...next.changedPaths])].sort();
      }
    }
  }
  return { deletions, validations: [...byTip.values()] };
};

export const selectIntegrationPlan = (entry) => {
  if (entry.tier === 'docs') {
    return {
      applicable: false,
      reason: 'docs-only fast path',
      migration: false,
      e2eMode: 'none',
      rust: false,
      docker: false,
    };
  }
  const paths = entry.changedPaths;
  const has = (predicate) => Array.isArray(paths) && paths.some(predicate);
  const fullAll = entry.fullIntegration === true;
  const touchesDb = has(isDbPath);
  const touchesBackend = has(isSourceOrTestPath);
  const touchesRust = has(isRustPath);
  const touchesDocker = has(isDockerPath);
  const touchesContract = has(isContractInputPath);
  const touchesTooling = has(isToolingClassPath);
  const touchesCiClass = has(isCiClassPath);
  const backendClass = touchesBackend || touchesDb || touchesTooling || touchesDocker || touchesContract;
  const applicable = fullAll || backendClass || touchesRust || touchesCiClass;

  if (!applicable) {
    return {
      applicable: false,
      reason: 'no backend, database, Docker, Rust or CI-relevant paths',
      migration: false,
      e2eMode: 'none',
      rust: false,
      docker: false,
    };
  }

  const unknownBase = paths === null;
  const rust =
    touchesRust ||
    (fullAll &&
      (unknownBase ||
        entry.isTag === true ||
        entry.targetsMaster === true ||
        entry.reasons.includes('mixed reference push')));
  const migration =
    fullAll ||
    touchesDb ||
    touchesBackend ||
    touchesDocker ||
    touchesContract ||
    touchesTooling ||
    touchesCiClass;
  let e2eMode = 'none';
  if (fullAll) e2eMode = 'all';
  else if (touchesBackend || touchesDb || touchesDocker || touchesContract || touchesTooling || touchesCiClass) {
    e2eMode = 'related';
  }
  const docker =
    touchesDocker ||
    touchesBackend ||
    touchesDb ||
    fullAll ||
    entry.targetsMaster === true ||
    entry.isTag === true;

  return {
    applicable: true,
    reason: fullAll ? 'conservative full fallback' : 'changed paths',
    migration,
    e2eMode,
    rust,
    docker,
  };
};

export const redactText = (text) =>
  String(text)
    .replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/giu, (match) => {
      try {
        const parsed = new URL(match);
        return `${parsed.protocol}//[redacted]@${parsed.host}${parsed.pathname}`;
      } catch {
        return 'postgresql://[redacted]';
      }
    })
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/giu, '$1[redacted]')
    .replace(/((?:password|passwd|secret|token|jwt[_-]?secret|encryption[_-]?key)\s*[=:]\s*)[^\s'",;]+/giu, '$1[redacted]');

const tailText = (text, maxLines = 40, maxChars = 6000) => {
  const lines = String(text).split('\n');
  const tailed = lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
  return tailed.length > maxChars ? tailed.slice(tailed.length - maxChars) : tailed;
};

const appendCapped = (current, chunk, maxChars) => {
  const next = current + chunk;
  return next.length > maxChars ? next.slice(next.length - maxChars) : next;
};

const toolDirs = () => {
  const home = os.homedir();
  return [
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'node', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.local', 'bin'),
  ].filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
};

const toolPath = () => {
  const existing = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return [...new Set([...toolDirs(), ...existing])].join(path.delimiter);
};

const baseEnv = (extra = {}) => {
  const allowed = [
    'HOME',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'CARGO_HOME',
    'RUSTUP_HOME',
    'BUN_INSTALL_CACHE_DIR',
  ];
  const env = {};
  for (const key of allowed) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (env.HOME === undefined) env.HOME = os.homedir();
  if (env.TMPDIR === undefined) env.TMPDIR = '/tmp';
  env.PATH = toolPath();
  env.TERM = 'dumb';
  return { ...env, ...extra };
};

const executableCache = new Map();
const resolveExecutable = (name) => {
  if (executableCache.has(name)) return executableCache.get(name);
  const candidates = [];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  const home = os.homedir();
  if (name === 'bun') candidates.push(path.join(home, '.bun', 'bin', name));
  if (name === 'node') candidates.push(path.join(home, '.local', 'node', 'bin', name));
  if (name === 'cargo' || name === 'rustc') candidates.push(path.join(home, '.cargo', 'bin', name));
  candidates.push(
    path.join(home, '.local', 'bin', name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    `/bin/${name}`,
  );
  for (const candidate of new Set(candidates)) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      executableCache.set(name, candidate);
      return candidate;
    } catch {}
  }
  executableCache.set(name, null);
  return null;
};

export const resetExecutableCache = () => executableCache.clear();

const syncCommand = (command, args, { timeoutMs = 5000, cwd, env } = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? baseEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

const firstLine = (value) =>
  String(value)
    .split('\n')[0]
    .trim();

export const collectToolFingerprint = (cwd) => {
  const bunExe = resolveExecutable('bun');
  const nodeExe = resolveExecutable('node');
  const dockerExe = resolveExecutable('docker');
  const cargoExe = resolveExecutable('cargo');
  const rustcExe = resolveExecutable('rustc');
  const env = baseEnv();

  let bunVersion = null;
  if (bunExe !== null) {
    const result = syncCommand(bunExe, ['--version'], { env });
    if (result.status === 0) bunVersion = firstLine(result.stdout) || null;
  }
  let rustcVersion = null;
  if (rustcExe !== null) {
    const result = syncCommand(rustcExe, ['--version'], { env });
    if (result.status === 0) rustcVersion = firstLine(result.stdout) || null;
  }
  let cargoVersion = null;
  if (cargoExe !== null) {
    const result = syncCommand(cargoExe, ['--version'], { env });
    if (result.status === 0) cargoVersion = firstLine(result.stdout) || null;
  }

  let dockerClientVersion = null;
  let dockerServerVersion = null;
  let dockerMemoryLimitSupported = null;
  let postgresImageId = null;
  if (dockerExe !== null) {
    const client = syncCommand(dockerExe, ['--version'], { env });
    if (client.status === 0) dockerClientVersion = firstLine(client.stdout) || null;
    const info = syncCommand(dockerExe, ['info', '--format', '{{.ServerVersion}}|{{.MemoryLimit}}'], {
      env,
      cwd,
      timeoutMs: 5000,
    });
    if (info.status === 0) {
      const [server, memory] = firstLine(info.stdout).split('|');
      dockerServerVersion = server && server.length > 0 ? server : null;
      if (memory === 'true') dockerMemoryLimitSupported = true;
      else if (memory === 'false') dockerMemoryLimitSupported = false;
    }
    if (dockerServerVersion !== null) {
      const image = syncCommand(dockerExe, ['image', 'inspect', PG_IMAGE, '--format', '{{.Id}}'], {
        env,
        cwd,
        timeoutMs: 5000,
      });
      if (image.status === 0) postgresImageId = firstLine(image.stdout) || null;
    }
  }

  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    nodeExecutable: nodeExe,
    bunVersion,
    rustcVersion,
    cargoVersion,
    dockerClientVersion,
    dockerServerVersion,
    dockerMemoryLimitSupported,
    postgresImageId,
  };
};

export const computeHookHash = (currentRoot) => {
  const hash = crypto.createHash('sha256');
  for (const relative of [...HOOK_IMPLEMENTATION_FILES].sort()) {
    hash.update(relative);
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(path.join(currentRoot, relative)));
    } catch {
      hash.update('MISSING');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
};

const repoKeyFor = (root) => {
  let common = null;
  const absolute = defaultGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (absolute.status === 0 && absolute.stdout.trim().length > 0) {
    common = absolute.stdout.trim();
  } else {
    const relative = defaultGit(root, ['rev-parse', '--git-common-dir']);
    if (relative.status !== 0 || relative.stdout.trim().length === 0) {
      throw new PrePushError('cannot resolve the repository common git directory');
    }
    common = path.resolve(root, relative.stdout.trim());
  }
  try {
    common = fs.realpathSync(common);
  } catch {}
  return { commonDir: common, repoKey: sha256Hex(common).slice(0, 16) };
};

export const cacheRootFor = (root) => {
  const { repoKey } = repoKeyFor(root);
  const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cacheBase, 'minepanel-pre-push', repoKey);
};

export const computeCacheKey = ({ tier, oid, fingerprint, hookHash, scope }) =>
  sha256Hex(
    JSON.stringify({
      schema: CACHE_SCHEMA_VERSION,
      validation: VALIDATION_VERSION,
      tier,
      oid,
      scope,
      hookHash,
      fingerprint,
    }),
  );

const scopeHashFor = (value) => sha256Hex(JSON.stringify(value));

const cacheFileFor = (cacheRoot, tier, oid, key) =>
  path.join(cacheRoot, 'cache', tier, `${oid}-${key.slice(0, 24)}.json`);

const readCache = (cacheRoot, tier, oid, key, scope) => {
  const file = cacheFileFor(cacheRoot, tier, oid, key);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      data.schema !== CACHE_SCHEMA_VERSION ||
      data.validation !== VALIDATION_VERSION ||
      data.tier !== tier ||
      data.oid !== oid ||
      data.key !== key ||
      data.scope !== scope ||
      data.status !== 'passed'
    ) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
};

const writeCache = (cacheRoot, tier, oid, key, scope, payload) => {
  const file = cacheFileFor(cacheRoot, tier, oid, key);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    const body = JSON.stringify(
      {
        schema: CACHE_SCHEMA_VERSION,
        validation: VALIDATION_VERSION,
        tier,
        oid,
        key,
        scope,
        status: 'passed',
        ...payload,
      },
      null,
      2,
    );
    fs.writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
};

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && error.code === 'EPERM';
  }
};

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PrePushError('validation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PrePushError('validation aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export const acquireLock = async (cacheRoot, { signal, timeoutMs = 15_000, log } = {}) => {
  fs.mkdirSync(cacheRoot, { recursive: true });
  const lockPath = path.join(cacheRoot, 'lock.json');
  const deadline = Date.now() + timeoutMs;
  let warned = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), host: os.hostname() }),
        );
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (data.pid === process.pid) fs.rmSync(lockPath, { force: true });
          } catch {}
        },
      };
    } catch (error) {
      if (!(error instanceof Error) || error.code !== 'EEXIST') throw error;
      let stale = false;
      let holderPid = null;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 2 * 60 * 60 * 1000) stale = true;
        const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        holderPid = Number.isInteger(data.pid) ? data.pid : null;
        if (holderPid !== null && !pidAlive(holderPid)) stale = true;
      } catch {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 5_000) stale = true;
        } catch {}
      }
      if (stale) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {}
        continue;
      }
      if (Date.now() > deadline) {
        throw new PrePushError(
          `another pre-push validation is already running${holderPid ? ` (pid ${holderPid})` : ''}; wait for it to finish`,
        );
      }
      if (!warned) {
        log?.(`[pre-push] waiting for another validation in this repository to finish`);
        warned = true;
      }
      await sleep(250, signal);
    }
  }
};

const activeChildren = new Set();
const killChildGroup = (child, signal) => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
};

const TERMINATE_GRACE_MS = 2_000;
const DRAIN_DEADLINE_MS = 2_000;

export const runCommand = (command, args, { cwd, env, timeoutMs, signal, maxBuffer = 4 * 1024 * 1024 }) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        status: null,
        signal: null,
        error,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: Boolean(signal?.aborted),
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer = null;
    let drainTimer = null;

    const cleanup = () => {
      activeChildren.delete(child);
      clearTimeout(timeoutTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (drainTimer !== null) clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (status, exitSignal, error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        status,
        signal: exitSignal,
        error,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    };
    // A grandchild that escaped the process group can keep stdout/stderr open
    // after the direct child exited or was SIGKILLed, so 'close' may never
    // fire. Once the child has exited (or termination started) settle within a
    // bounded drain deadline, destroying the pipes instead of hanging.
    const destroyStdio = () => {
      for (const stream of [child.stdout, child.stderr]) {
        try {
          stream?.removeAllListeners('data');
          stream?.destroy();
        } catch {}
      }
    };
    const scheduleDrainDeadline = () => {
      if (settled || drainTimer !== null) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        killChildGroup(child, 'SIGKILL');
        destroyStdio();
        finish(child.exitCode ?? null, child.signalCode ?? 'SIGKILL');
      }, DRAIN_DEADLINE_MS);
    };
    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        scheduleDrainDeadline();
        return;
      }
      killChildGroup(child, 'SIGTERM');
      if (killTimer === null) {
        killTimer = setTimeout(() => {
          killTimer = null;
          killChildGroup(child, 'SIGKILL');
          scheduleDrainDeadline();
        }, TERMINATE_GRACE_MS);
      }
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      stdout = appendCapped(stdout, chunk.toString(), maxBuffer);
    });
    child.stderr.on('data', (chunk) => {
      stderr = appendCapped(stderr, chunk.toString(), maxBuffer);
    });
    child.on('error', (error) => finish(null, null, error));
    child.on('exit', () => scheduleDrainDeadline());
    child.on('close', (code, exitSignal) => finish(code, exitSignal));
  });

const describeFailure = (label, result) => {
  const flags = [];
  if (result.timedOut) flags.push('timed out');
  if (result.aborted) flags.push('aborted');
  flags.push(result.status === null ? 'spawn/exit error' : `exit ${result.status}`);
  if (result.signal) flags.push(`signal ${result.signal}`);
  if (result.error instanceof Error) flags.push(result.error.message);
  const output = redactText([result.stderr, result.stdout].filter((part) => part.length > 0).join('\n'));
  const tail = tailText(output.trim(), 40, 6000);
  return `${label} failed (${flags.join(', ')}, ${(result.durationMs / 1000).toFixed(1)}s)${tail ? `\n${tail}` : ''}`;
};

const step = async (state, label, command, args, options, summary) => {
  const result = await state.run(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    signal: state.signal,
  });
  if (result.timedOut || result.aborted || result.status !== 0 || result.error !== undefined) {
    const failure = describeFailure(label, result);
    state.checks.push({
      name: label,
      status: result.timedOut || result.aborted ? 'timeout-or-abort' : 'failed',
      durationMs: result.durationMs,
    });
    throw new PrePushError(failure);
  }
  state.checks.push({ name: label, status: 'passed', durationMs: result.durationMs });
  const suffix = summary ? ` (${summary(result)})` : '';
  state.log(`[pre-push]   ${label} ok ${(result.durationMs / 1000).toFixed(1)}s${suffix}`);
  return result;
};

const readBunRequirement = (root, oid, extraEnv) => {
  const result = defaultGit(root, ['show', `${oid}:package.json`], { extraEnv });
  if (result.status !== 0) {
    throw new PrePushError(`target commit ${oid} has no package.json; refusing to skip validation`);
  }
  let pkg;
  try {
    pkg = JSON.parse(result.stdout);
  } catch {
    throw new PrePushError(`target commit ${oid} has an unreadable package.json`);
  }
  if (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('bun@')) {
    return pkg.packageManager.slice(4);
  }
  if (typeof pkg.engines?.bun === 'string' && pkg.engines.bun.length > 0) {
    return pkg.engines.bun;
  }
  return null;
};

const assertBunVersion = (fingerprint, requirement) => {
  if (fingerprint.bunVersion === null) {
    const expected = requirement === null ? '' : ` ${requirement}`;
    throw new PrePushError(
      `Bun${expected} is required for pre-push validation but 'bun' was not found (checked PATH and ~/.bun/bin); install Bun${expected}`,
    );
  }
  if (requirement !== null && requirement !== fingerprint.bunVersion) {
    throw new PrePushError(
      `Bun ${requirement} is required by package.json (found ${fingerprint.bunVersion}); install Bun ${requirement}`,
    );
  }
};

const assertTargetTreeContract = (root, oid, tier, extraEnv) => {
  const required = [
    '.githooks/pre-push',
    'package.json',
    'scripts/check-package-scripts.mjs',
    'scripts/check-deployment-contract.mjs',
  ];
  if (tier !== 'docs') {
    required.push('scripts/check-sealed-enrollment-build.mjs');
  }
  for (const relative of required) {
    const result = defaultGit(root, ['cat-file', '-e', `${oid}:${relative}`], { extraEnv });
    if (result.status !== 0) {
      throw new PrePushError(
        `target commit ${oid} lacks ${relative}; branch predates the local-gates contract (merge or rebase onto master); refusing to skip validation`,
      );
    }
  }
  const hook = defaultGit(root, ['ls-tree', oid, '--', '.githooks/pre-push'], { extraEnv });
  if (hook.status !== 0 || !hook.stdout.startsWith('100755 blob ')) {
    throw new PrePushError(
      `target commit ${oid} does not track an executable .githooks/pre-push; refusing to skip validation`,
    );
  }
};

const listAntiSlopTests = (worktree) => {
  const dir = path.join(worktree, 'tools', 'oxlint', 'anti-slop', 'rules');
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    throw new PrePushError('missing tools/oxlint/anti-slop/rules in the target tree');
  }
  const files = entries
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => path.join('tools', 'oxlint', 'anti-slop', 'rules', name));
  if (files.length === 0) {
    throw new PrePushError('no anti-slop rule tests found in the target tree');
  }
  return files;
};

const listE2eSpecsInTree = (worktree) => {
  const dir = path.join(worktree, 'test');
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    throw new PrePushError('missing test/ directory in the target tree');
  }
  return entries
    .filter((name) => name.endsWith('.e2e-spec.ts'))
    .sort()
    .map((name) => `test/${name}`);
};

const E2E_ENV = (pgUrl) => ({
  TEST_DATABASE_URL: pgUrl,
  DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/ambient_sentinel',
  JWT_SECRET: 'e2e-jwt-secret-must-be-at-least-some-characters-long',
  JWT_EXPIRES_IN: '15m',
  ENCRYPTION_KEY: '0'.repeat(64),
  CORS_ORIGIN: 'http://localhost:3000',
  REQUIRE_ADMIN_APPROVAL: 'false',
  PANEL_VERSION: '1.0.0',
});

const selectE2eSpecs = (state, worktree, entry, plan) => {
  if (plan.e2eMode === 'all') {
    return listE2eSpecsInTree(worktree);
  }
  if (plan.e2eMode !== 'related') return [];
  const changed = Array.isArray(entry.changedPaths) ? entry.changedPaths : [];
  const selected = new Set();
  for (const relative of changed) {
    if (relative.startsWith('test/') && relative.endsWith('.e2e-spec.ts')) {
      if (fs.existsSync(path.join(worktree, relative))) selected.add(relative);
    }
  }
  if (changed.some(isDbPath)) {
    for (const relative of ['test/database-migration.e2e-spec.ts', 'test/database-roles.e2e-spec.ts']) {
      if (fs.existsSync(path.join(worktree, relative))) selected.add(relative);
    }
  }
  if (changed.some(isContractInputPath)) {
    const relative = 'test/deployment-contract.e2e-spec.ts';
    if (fs.existsSync(path.join(worktree, relative))) selected.add(relative);
  }
  const candidates = changed.filter(
    (relative) =>
      /\.(?:ts|js|mjs|cjs)$/u.test(relative) &&
      (relative.startsWith('src/') || relative.startsWith('test/')) &&
      fs.existsSync(path.join(worktree, relative)),
  );
  if (candidates.length > 0) {
    const bunExe = resolveExecutable('bun');
    if (bunExe === null) throw new PrePushError('Bun is required to select related e2e specs');
    const result = syncCommand(
      bunExe,
      ['run', 'test:e2e', '--', '--listTests', '--findRelatedTests', ...candidates],
      {
        cwd: worktree,
        env: baseEnv({ ...state.extraEnv, ...E2E_ENV('postgresql://unused:unused@127.0.0.1:1/ambient_sentinel') }),
        timeoutMs: 120_000,
      },
    );
    if (result.status !== 0) {
      const detail = redactText(`${result.stderr}\n${result.stdout}`).trim();
      throw new PrePushError(
        `selecting related e2e specs failed (exit ${result.status ?? 'null'})${detail ? `\n${tailText(detail, 20, 3000)}` : ''}`,
      );
    }
    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.endsWith('.e2e-spec.ts')) continue;
      const absolute = path.isAbsolute(trimmed) ? trimmed : path.resolve(worktree, trimmed);
      const relative = path.relative(worktree, absolute);
      if (!relative.startsWith('..') && fs.existsSync(path.join(worktree, relative))) {
        selected.add(relative);
      }
    }
  }
  return [...selected].sort();
};

const materializeWorktree = (root, oid, cacheRoot, extraEnv) => {
  const tmpRoot = path.join(cacheRoot, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = path.join(tmpRoot, `wt-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
  const result = defaultGit(root, ['worktree', 'add', '--detach', '--quiet', dir, oid], { extraEnv });
  if (result.status !== 0) {
    const detail = redactText((result.stderr || result.stdout || '').trim());
    throw new PrePushError(`cannot materialize commit ${oid} in a temporary worktree${detail ? `: ${detail}` : ''}`);
  }
  let adminDir = null;
  try {
    const gitFile = fs.readFileSync(path.join(dir, '.git'), 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/mu.exec(gitFile);
    if (match) adminDir = path.resolve(dir, match[1]);
  } catch {}
  return { dir, adminDir };
};

const removeMaterializedWorktree = (root, materialized, extraEnv) => {
  if (materialized === null) return;
  const { dir } = materialized;
  const removed = defaultGit(root, ['worktree', 'remove', '--force', dir], { extraEnv });
  if (removed.status === 0 && !fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  if (materialized.adminDir !== null) {
    try {
      fs.rmSync(materialized.adminDir, { recursive: true, force: true });
    } catch {}
  }
  if (fs.existsSync(dir)) {
    throw new PrePushError(`failed to remove temporary worktree ${dir}`);
  }
};

const cleanupStaleResources = async (state, cacheRoot) => {
  const { root, extraEnv, log } = state;
  const tmpRoot = path.join(cacheRoot, 'tmp');
  if (fs.existsSync(tmpRoot)) {
    const listed = defaultGit(root, ['worktree', 'list', '--porcelain'], { extraEnv });
    if (listed.status === 0) {
      const blocks = listed.stdout.split(/\n\n/u);
      for (const block of blocks) {
        const match = /^worktree (.+)$/mu.exec(block);
        if (!match) continue;
        const worktreePath = match[1].trim();
        if (!worktreePath.startsWith(tmpRoot + path.sep)) continue;
        log(`[pre-push] cleaning stale temporary worktree ${worktreePath}`);
        const materialized = { dir: worktreePath, adminDir: null };
        try {
          const gitFile = fs.readFileSync(path.join(worktreePath, '.git'), 'utf8').trim();
          const gitdirMatch = /^gitdir:\s*(.+)$/mu.exec(gitFile);
          if (gitdirMatch) materialized.adminDir = path.resolve(worktreePath, gitdirMatch[1]);
        } catch {}
        try {
          removeMaterializedWorktree(root, materialized, extraEnv);
        } catch (error) {
          log(`[pre-push] warning: ${error instanceof Error ? error.message : 'stale worktree cleanup failed'}`);
        }
      }
    }
  }
  const dockerExe = resolveExecutable('docker');
  if (dockerExe !== null && state.fingerprint.dockerServerVersion !== null) {
    const result = syncCommand(
      dockerExe,
      [
        'ps',
        '-a',
        '--filter',
        `label=minepanel.pre-push.repo=${state.repoKey}`,
        '--format',
        '{{.Names}}|{{.Label "minepanel.pre-push.pid"}}',
      ],
      { cwd: root, env: state.env, timeoutMs: 10_000 },
    );
    if (result.status === 0) {
      for (const line of result.stdout.split('\n')) {
        const [name, pidText] = line.trim().split('|');
        if (!name) continue;
        const pid = Number(pidText);
        if (pidAlive(pid)) continue;
        log(`[pre-push] cleaning stale disposable PostgreSQL container ${name}`);
        syncCommand(dockerExe, ['rm', '-f', '-v', name], { cwd: root, env: state.env, timeoutMs: 20_000 });
      }
    }
  }
};

const runDocsTier = async (state, worktree) => {
  const bunExe = resolveExecutable('bun');
  if (bunExe === null) throw new PrePushError('Bun is required for pre-push validation');
  const env = baseEnv(state.extraEnv);
  await step(
    state,
    'package scripts contract',
    bunExe,
    ['run', 'check:scripts'],
    { cwd: worktree, env, timeoutMs: TIMEOUTS.contract },
  );
  await step(
    state,
    'deployment contract',
    bunExe,
    ['run', 'check:deployment'],
    { cwd: worktree, env, timeoutMs: TIMEOUTS.contract },
  );
};

const installDependencies = async (state, worktree) => {
  const bunExe = resolveExecutable('bun');
  if (bunExe === null) throw new PrePushError('Bun is required for pre-push validation');
  await step(
    state,
    'dependencies (bun install --frozen-lockfile)',
    bunExe,
    ['install', '--frozen-lockfile', '--no-progress'],
    { cwd: worktree, env: baseEnv(state.extraEnv), timeoutMs: TIMEOUTS.install },
  );
};

const runFastTier = async (state, worktree, entry) => {
  const bunExe = resolveExecutable('bun');
  const nodeExe = resolveExecutable('node') ?? process.execPath;
  if (bunExe === null) throw new PrePushError('Bun is required for pre-push validation');
  const env = baseEnv(state.extraEnv);
  await installDependencies(state, worktree);

  await step(state, 'package scripts contract', bunExe, ['run', 'check:scripts'], {
    cwd: worktree,
    env,
    timeoutMs: TIMEOUTS.contract,
  });
  await step(state, 'deployment contract', bunExe, ['run', 'check:deployment'], {
    cwd: worktree,
    env,
    timeoutMs: TIMEOUTS.contract,
  });
  await step(state, 'script tests', bunExe, ['run', 'test:scripts'], {
    cwd: worktree,
    env,
    timeoutMs: TIMEOUTS.testScripts,
    summary: (result) => tailText(result.stdout.trim().split('\n').pop() ?? '', 1, 120),
  });
  const antiSlopFiles = listAntiSlopTests(worktree);
  await step(
    state,
    'anti-slop rule tests',
    nodeExe,
    ['--experimental-strip-types', '--test', ...antiSlopFiles],
    { cwd: worktree, env, timeoutMs: TIMEOUTS.antiSlop },
  );

  const parallel = [
    ['lint (typecheck + oxlint + biome + sealed source)', bunExe, ['run', 'lint:ci'], TIMEOUTS.lint],
    ['build (nest + sealed enrollment)', bunExe, ['run', 'build'], TIMEOUTS.build],
  ].map(async ([label, command, args, timeoutMs]) => {
    const result = await state.run(command, args, { cwd: worktree, env, timeoutMs, signal: state.signal });
    if (result.timedOut || result.aborted || result.status !== 0 || result.error !== undefined) {
      const failure = describeFailure(label, result);
      state.checks.push({ name: label, status: 'failed', durationMs: result.durationMs });
      return { ok: false, failure };
    }
    state.checks.push({ name: label, status: 'passed', durationMs: result.durationMs });
    state.log(`[pre-push]   ${label} ok ${(result.durationMs / 1000).toFixed(1)}s`);
    return { ok: true, result };
  });
  const outcomes = await Promise.all(parallel);
  const failed = outcomes.filter((outcome) => !outcome.ok);
  if (failed.length > 0) {
    throw new PrePushError(failed.map((outcome) => outcome.failure).join('\n'));
  }

  await step(
    state,
    'sealed enrollment gate',
    bunExe,
    ['scripts/check-sealed-enrollment-build.mjs', '--require-dist'],
    { cwd: worktree, env, timeoutMs: TIMEOUTS.sealed },
  );
  await step(state, 'compiled TOTP smoke', bunExe, ['run', 'smoke:totp'], {
    cwd: worktree,
    env,
    timeoutMs: TIMEOUTS.totp,
  });

  const changed = Array.isArray(entry.changedPaths) ? entry.changedPaths : null;
  if (changed === null) {
    await step(
      state,
      'full unit tests (unknown base fallback)',
      bunExe,
      ['run', 'test', '--', '--runInBand'],
      {
        cwd: worktree,
        env,
        timeoutMs: TIMEOUTS.relatedUnit,
        summary: (result) => tailText(result.stdout.trim().split('\n').pop() ?? '', 1, 120),
      },
    );
  } else {
    const candidates = changed.filter(
      (relative) =>
        relative.startsWith('src/') &&
        /\.(?:ts|tsx|js|mjs)$/u.test(relative) &&
        fs.existsSync(path.join(worktree, relative)),
    );
    if (candidates.length === 0) {
      state.log('[pre-push]   related unit tests not-applicable (no changed src files)');
      state.checks.push({ name: 'related unit tests', status: 'not-applicable', durationMs: 0 });
    } else {
      const limited = candidates.slice(0, 200);
      await step(
        state,
        'related unit tests',
        bunExe,
        ['run', 'test', '--', '--runInBand', '--findRelatedTests', ...limited, '--passWithNoTests'],
        {
          cwd: worktree,
          env,
          timeoutMs: TIMEOUTS.relatedUnit,
          summary: (result) => tailText(result.stdout.trim().split('\n').pop() ?? '', 1, 120),
        },
      );
    }
  }
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : null;
      server.close(() => {
        if (port === null) reject(new Error('cannot allocate a loopback port'));
        else resolve(port);
      });
    });
  });

const startPostgres = async (state, worktree) => {
  const dockerExe = resolveExecutable('docker');
  if (dockerExe === null) {
    throw new PrePushError('Docker is required for the pre-push integration tier but docker was not found');
  }
  if (state.fingerprint.postgresImageId === null) {
    throw new PrePushError(
      `${PG_IMAGE} image is not available locally; load or pull the pinned image before pushing (the hook never pulls images)`,
    );
  }
  const port = await freePort();
  const password = crypto.randomBytes(12).toString('hex');
  const name = `mpph-prepush-${state.repoKey}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const env = state.env;
  const runResult = await state.run(
    dockerExe,
    [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      'minepanel.pre-push=1',
      '--label',
      `minepanel.pre-push.repo=${state.repoKey}`,
      '--label',
      `minepanel.pre-push.pid=${process.pid}`,
      '-e',
      'POSTGRES_USER=minepanel_test',
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-e',
      'POSTGRES_DB=minepanel_test',
      '-p',
      `127.0.0.1:${port}:5432`,
      PG_IMAGE,
    ],
    { cwd: worktree, env, timeoutMs: TIMEOUTS.docker, signal: state.signal },
  );
  if (runResult.status !== 0 || runResult.error !== undefined || runResult.timedOut || runResult.aborted) {
    await state.run(dockerExe, ['rm', '-f', '-v', name], {
      cwd: worktree,
      env,
      timeoutMs: 20_000,
    });
    throw new PrePushError(describeFailure('start disposable PostgreSQL 16', runResult));
  }
  const testUrl = `postgresql://minepanel_test:${password}@127.0.0.1:${port}/minepanel_test`;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await state.run(dockerExe, ['rm', '-f', '-v', name], {
      cwd: worktree,
      env,
      timeoutMs: 30_000,
    });
    const remaining = await state.run(
      dockerExe,
      ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'],
      { cwd: worktree, env, timeoutMs: 10_000 },
    );
    if (remaining.status === 0 && remaining.stdout.trim().length > 0) {
      throw new PrePushError(`disposable PostgreSQL container ${name} was not removed`);
    }
  };
  const deadline = Date.now() + 60_000;
  let ready = false;
  let lastDetail = '';
  while (Date.now() < deadline) {
    if (state.signal?.aborted) break;
    const probe = await state.run(
      dockerExe,
      ['exec', name, 'pg_isready', '-U', 'minepanel_test', '-d', 'minepanel_test'],
      { cwd: worktree, env, timeoutMs: 5_000, signal: state.signal },
    );
    if (probe.status === 0) {
      ready = true;
      break;
    }
    lastDetail = redactText(probe.stderr || probe.stdout || '');
    try {
      await sleep(500, state.signal);
    } catch {
      break;
    }
  }
  if (!ready) {
    const logs = await state.run(dockerExe, ['logs', '--tail', '30', name], {
      cwd: worktree,
      env,
      timeoutMs: 10_000,
    });
    try {
      await stop();
    } catch {}
    throw new PrePushError(
      `disposable PostgreSQL 16 did not become ready${lastDetail ? `: ${firstLine(lastDetail)}` : ''}${
        logs.status === 0 ? `\n${tailText(redactText([logs.stderr, logs.stdout].join('\n')), 20, 3000)}` : ''
      }`,
    );
  }
  return { name, port, password, testUrl, stop };
};

const runRoleSmoke = async (state, worktree, pg) => {
  const bunExe = resolveExecutable('bun');
  const dockerExe = resolveExecutable('docker');
  if (bunExe === null || dockerExe === null) throw new PrePushError('Bun and Docker are required for role smoke');
  await step(
    state,
    'role smoke: create scratch database',
    dockerExe,
    ['exec', pg.name, 'psql', '-U', 'minepanel_test', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'CREATE DATABASE minepanel_roles'],
    { cwd: worktree, env: state.env, timeoutMs: TIMEOUTS.roleSmoke },
  );
  const ownerPassword = crypto.randomBytes(12).toString('hex');
  const appPassword = crypto.randomBytes(12).toString('hex');
  const base = `127.0.0.1:${pg.port}/minepanel_roles`;
  const roleEnv = roleEnvFor(
    `postgresql://minepanel_test:${pg.password}@${base}`,
    `postgresql://minepanel_owner:${ownerPassword}@${base}`,
    `postgresql://minepanel_app:${appPassword}@${base}`,
  );
  await step(
    state,
    'role smoke: migrate-cli role provisioning',
    bunExe,
    ['src/db/migrate-cli.ts'],
    {
      cwd: worktree,
      env: baseEnv({ ...state.extraEnv, ...roleEnv }),
      timeoutMs: TIMEOUTS.roleSmoke,
    },
  );
  const roles = await state.run(
    dockerExe,
    [
      'exec',
      pg.name,
      'psql',
      '-U',
      'minepanel_test',
      '-d',
      'minepanel_roles',
      '-tAc',
      "SELECT count(*) FROM pg_roles WHERE rolname IN ('minepanel_owner', 'minepanel_app') AND rolsuper = false",
    ],
    { cwd: worktree, env: state.env, timeoutMs: 30_000, signal: state.signal },
  );
  if (roles.status !== 0 || roles.stdout.trim() !== '2') {
    throw new PrePushError(
      `role smoke assertion failed: expected 2 non-superuser roles (got ${JSON.stringify(roles.stdout.trim())})`,
    );
  }
  const privilege = await state.run(
    dockerExe,
    [
      'exec',
      pg.name,
      'psql',
      '-U',
      'minepanel_test',
      '-d',
      'minepanel_roles',
      '-tAc',
      "SELECT has_table_privilege('minepanel_app', 'public.audit_log', 'UPDATE')",
    ],
    { cwd: worktree, env: state.env, timeoutMs: 30_000, signal: state.signal },
  );
  if (privilege.status !== 0 || privilege.stdout.trim() !== 'f') {
    throw new PrePushError(
      `role smoke assertion failed: runtime role must not have audit_log UPDATE privilege (got ${JSON.stringify(privilege.stdout.trim())})`,
    );
  }
  state.checks.push({ name: 'role provisioning and isolation assertions', status: 'passed', durationMs: 0 });
  state.log('[pre-push]   role isolation assertions ok');
  return {
    adminUrl: `postgresql://minepanel_test:${pg.password}@${base}`,
    migrationUrl: `postgresql://minepanel_owner:${ownerPassword}@${base}`,
    appUrl: `postgresql://minepanel_app:${appPassword}@${base}`,
  };
};

const roleEnvFor = (adminUrl, migrationUrl, appUrl) => ({
  NODE_ENV: 'production',
  ADMIN_DATABASE_URL: adminUrl,
  MIGRATION_DATABASE_URL: migrationUrl,
  DATABASE_URL: appUrl,
});

const runRustTier = async (state, worktree) => {
  const cargoExe = resolveExecutable('cargo');
  if (cargoExe === null) {
    throw new PrePushError('cargo is required for Rust pre-push validation but was not found');
  }
  const env = baseEnv({
    ...state.extraEnv,
    CARGO_TARGET_DIR: path.join(state.cacheRoot, 'cargo-target'),
  });
  const cwd = path.join(worktree, 'fs-helper');
  await step(state, 'rust fmt check', cargoExe, ['fmt', '--check'], {
    cwd,
    env,
    timeoutMs: TIMEOUTS.rust,
  });
  await step(
    state,
    'rust clippy',
    cargoExe,
    ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings'],
    { cwd, env, timeoutMs: TIMEOUTS.rust },
  );
  await step(state, 'rust tests', cargoExe, ['test', '--locked'], {
    cwd,
    env,
    timeoutMs: TIMEOUTS.rust,
  });
};

const runDockerSmoke = async (state, worktree, pg, roleUrls, plan) => {
  const bunExe = resolveExecutable('bun');
  const dockerExe = resolveExecutable('docker');
  if (bunExe === null || dockerExe === null || pg === null || roleUrls === null) {
    throw new PrePushError('Docker lifecycle smoke requires Bun, Docker, PostgreSQL and migrated role URLs');
  }
  const imageCheck = await state.run(dockerExe, ['image', 'inspect', PINNED_MINECRAFT_IMAGE, '--format', '{{.Id}}'], {
    cwd: worktree,
    env: state.env,
    timeoutMs: 10_000,
    signal: state.signal,
  });
  if (imageCheck.status !== 0 || imageCheck.stdout.trim().length === 0) {
    throw new PrePushError(
      `pinned Minecraft image ${PINNED_MINECRAFT_IMAGE} is not available locally; load it before running the Docker lifecycle tier (the hook never pulls external images)`,
    );
  }
  if (!fs.existsSync(path.join(worktree, 'dist', 'src', 'main.js'))) {
    throw new PrePushError('dist/src/main.js is missing; run the build before Docker lifecycle validation');
  }
  const port = await freePort();
  await step(
    state,
    'trusted Docker lifecycle smoke',
    bunExe,
    ['run', 'docker:lifecycle'],
    {
      cwd: worktree,
      env: baseEnv({
        ...state.extraEnv,
        DATABASE_URL: roleUrls.appUrl,
        MINECRAFT_IMAGE: PINNED_MINECRAFT_IMAGE,
        MINEPANEL_PORT: String(port),
        CORS_ORIGIN: `http://127.0.0.1:${port}`,
        DOCKER_SOCKET: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
      }),
      timeoutMs: TIMEOUTS.dockerLifecycle,
      summary: (result) => tailText(result.stdout.trim().split('\n').pop() ?? '', 1, 120),
    },
  );
  await step(
    state,
    'trusted stopped-server backup smoke',
    bunExe,
    ['run', 'backup:smoke'],
    {
      cwd: worktree,
      env: baseEnv({
        ...state.extraEnv,
        DATABASE_URL: roleUrls.appUrl,
        BACKUP_SMOKE_PORT: String(await freePort()),
        DOCKER_SOCKET: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
      }),
      timeoutMs: TIMEOUTS.backupSmoke,
      summary: (result) => tailText(result.stdout.trim().split('\n').pop() ?? '', 1, 120),
    },
  );
  return plan;
};

const runIntegrationTier = async (state, worktree, entry, plan) => {
  const checksBefore = state.checks.length;
  const coverage = {
    dockerLifecycle: 'not-required',
    backupSmoke: 'not-required',
    postgres: 'not-required',
    rust: 'not-required',
  };
  let pg = null;
  let failure = null;
  let roleUrls = null;
  try {
    const needsPg = plan.migration || plan.e2eMode !== 'none' || plan.docker;
    if (needsPg) {
      pg = await startPostgres(state, worktree);
      coverage.postgres = 'fresh disposable postgres:16-alpine container';
      const bunExe = resolveExecutable('bun');
      if (bunExe === null) throw new PrePushError('Bun is required for the integration tier');
      await step(
        state,
        'apply migration chain (fresh PG16)',
        bunExe,
        ['run', 'db:migrate'],
        {
          cwd: worktree,
          env: baseEnv({
            ...state.extraEnv,
            DATABASE_URL: pg.testUrl,
            MIGRATION_DATABASE_URL: pg.testUrl,
          }),
          timeoutMs: TIMEOUTS.migration,
        },
      );
      if (plan.migration) {
        roleUrls = await runRoleSmoke(state, worktree, pg);
      }
      if (plan.e2eMode !== 'none') {
        const specs = selectE2eSpecs(state, worktree, entry, plan);
        if (specs.length === 0) {
          state.log('[pre-push]   related e2e specs not-applicable (no related suites)');
          state.checks.push({ name: 'related e2e specs', status: 'not-applicable', durationMs: 0 });
          coverage.e2e = 'not-applicable (no related suites)';
        } else {
          await step(
            state,
            `e2e (${plan.e2eMode === 'all' ? 'all suites' : 'relevant suites'}, ${specs.length} suites)`,
            bunExe,
            ['run', 'test:e2e', '--', '--runInBand', '--testTimeout=30000', ...specs],
            {
              cwd: worktree,
              env: baseEnv({ ...state.extraEnv, ...E2E_ENV(pg.testUrl) }),
              timeoutMs: TIMEOUTS.e2e,
              summary: (result) => {
                const tests = /Tests:\s+([^\n]+)/u.exec(result.stderr || result.stdout);
                return tests ? tests[1].trim() : `${specs.length} specs`;
              },
            },
          );
          coverage.e2e = plan.e2eMode === 'all' ? 'all e2e suites passed' : 'relevant e2e suites passed';
        }
      } else {
        coverage.e2e = 'not-applicable';
      }
    } else {
      coverage.postgres = 'not-applicable';
      coverage.e2e = 'not-applicable';
    }
    if (plan.rust) {
      await runRustTier(state, worktree);
      coverage.rust = 'cargo fmt/clippy/test passed';
    }
    if (plan.docker) {
      if (state.fingerprint.dockerMemoryLimitSupported !== true) {
        const reason =
          state.fingerprint.dockerMemoryLimitSupported === false
            ? 'Docker reports no memory-limit support (Pi cgroup_disable=memory)'
            : 'Docker daemon memory-limit capability could not be verified';
        coverage.dockerLifecycle = `unsupported: ${reason}`;
        coverage.backupSmoke = `unsupported: ${reason}`;
        state.log(
          `[pre-push]   Docker lifecycle/backup smoke NOT RUN: ${reason}; covered by CI trusted-lifecycle on a memory-capable runner (no assertion weakened)`,
        );
        state.checks.push({ name: 'trusted Docker lifecycle/backup smoke', status: 'unsupported-host', durationMs: 0 });
      } else {
        await runDockerSmoke(state, worktree, pg, roleUrls, plan);
        coverage.dockerLifecycle = 'trusted Docker lifecycle smoke passed';
        coverage.backupSmoke = 'stopped-server backup smoke passed';
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    if (pg !== null) {
      try {
        await pg.stop();
      } catch (error) {
        if (failure === null) failure = error;
        else state.log(`[pre-push] warning: PostgreSQL cleanup error: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }
  }
  if (failure !== null) throw failure;
  return { checks: state.checks.slice(checksBefore), coverage };
};

const refSummary = (entry) => {
  const refs = `${entry.localRef} -> ${entry.remoteRef}`;
  const changed = entry.changedKnown ? `${entry.changedPaths.length} changed path(s)` : 'unknown diff';
  const reasons = entry.reasons.length > 0 ? `; ${entry.reasons.join(', ')}` : '';
  return `${refs} ${entry.tip.slice(0, 12)} (${entry.tier}; ${changed}${reasons})`;
};

const planSummary = (plan) => {
  if (!plan.applicable) return `not applicable (${plan.reason})`;
  const parts = [];
  if (plan.migration) parts.push('migration/roles');
  if (plan.e2eMode !== 'none') parts.push(`e2e=${plan.e2eMode}`);
  if (plan.rust) parts.push('rust');
  if (plan.docker) parts.push('docker-smoke');
  return parts.length > 0 ? parts.join(', ') : 'baseline integration';
};

const defaultLog = (line) => {
  process.stderr.write(`${line}\n`);
};

export const executePrePush = async ({
  root,
  input,
  log = defaultLog,
  signal,
  extraEnv = {},
  fingerprint,
  run = runCommand,
  openLock = acquireLock,
} = {}) => {
  const startedAt = Date.now();
  const repoRoot = root ?? path.resolve(import.meta.dirname, '..');
  const refs = parsePrePushInput(input ?? '');
  const { deletions, validations } = classifyPush({ root: repoRoot, refs, extraEnv });
  if (validations.length === 0) {
    if (deletions.length > 0) log(`[pre-push] ${deletions.length} deletion(s); nothing to validate`);
    return { exitCode: 0, durationMs: Date.now() - startedAt, validated: 0 };
  }
  for (const entry of validations) {
    log(`[pre-push] ${refSummary(entry)}`);
  }

  const toolFingerprint = fingerprint ?? collectToolFingerprint(repoRoot);
  const hookHash = computeHookHash(repoRoot);
  const cacheRoot = cacheRootFor(repoRoot);
  const { repoKey } = repoKeyFor(repoRoot);
  const state = {
    root: repoRoot,
    run,
    log,
    signal,
    extraEnv,
    checks: [],
    fingerprint: toolFingerprint,
    env: baseEnv(extraEnv),
    hookHash,
    cacheRoot,
    repoKey,
  };

  const items = [];
  for (const entry of validations) {
    const bunRequirement = readBunRequirement(repoRoot, entry.tip, extraEnv);
    assertBunVersion(toolFingerprint, bunRequirement);
    assertTargetTreeContract(repoRoot, entry.tip, entry.tier, extraEnv);
    const plan = selectIntegrationPlan(entry);
    const baseScope = {
      changedPaths: entry.changedPaths === null ? null : [...entry.changedPaths].sort(),
      tier: entry.tier,
      fullIntegration: entry.fullIntegration,
      reasons: entry.reasons,
    };
    const fastScope = scopeHashFor({ kind: 'fast', ...baseScope });
    const integrationScope = scopeHashFor({ kind: 'integration', ...baseScope, plan });
    const fastKey = computeCacheKey({
      tier: 'fast',
      oid: entry.tip,
      fingerprint: toolFingerprint,
      hookHash,
      scope: fastScope,
    });
    const integrationKey = computeCacheKey({
      tier: 'integration',
      oid: entry.tip,
      fingerprint: toolFingerprint,
      hookHash,
      scope: integrationScope,
    });
    const docsScope = scopeHashFor({ kind: 'docs' });
    const docsKey = computeCacheKey({
      tier: 'docs',
      oid: entry.tip,
      fingerprint: toolFingerprint,
      hookHash,
      scope: docsScope,
    });
    items.push({ entry, plan, bunRequirement, baseScope, fastScope, integrationScope, fastKey, integrationKey, docsKey, docsScope });
  }

  const determineHits = () => {
    for (const item of items) {
      if (item.entry.tier === 'docs') {
        item.docsHit = readCache(cacheRoot, 'docs', item.entry.tip, item.docsKey, item.docsScope);
      } else {
        item.fastHit = readCache(cacheRoot, 'fast', item.entry.tip, item.fastKey, item.fastScope);
        item.integrationHit = item.plan.applicable
          ? readCache(cacheRoot, 'integration', item.entry.tip, item.integrationKey, item.integrationScope)
          : null;
      }
    }
    return items.some((item) =>
      item.entry.tier === 'docs'
        ? item.docsHit === null
        : item.fastHit === null || (item.plan.applicable && item.integrationHit === null),
    );
  };

  const needsWork = determineHits();
  const printKnownHits = () => {
    for (const item of items) {
      if (item.entry.tier === 'docs') {
        if (item.docsHit !== null) {
          log(`[pre-push] docs contract gate: cache hit ${item.entry.tip.slice(0, 12)}`);
        }
      } else {
        if (item.fastHit !== null) log(`[pre-push] fast gate: cache hit ${item.entry.tip.slice(0, 12)}`);
        if (item.plan.applicable) {
          if (item.integrationHit === null) {
            log(`[pre-push] integration tier planned: ${planSummary(item.plan)}`);
          } else {
            log(`[pre-push] integration tier: cache hit ${item.entry.tip.slice(0, 12)} (${planSummary(item.plan)})`);
            const coverage = item.integrationHit.coverage ?? {};
            if (typeof coverage.dockerLifecycle === 'string' && coverage.dockerLifecycle.startsWith('unsupported')) {
              log(`[pre-push]   coverage gap: Docker lifecycle ${coverage.dockerLifecycle}; covered by CI trusted-lifecycle`);
            }
          }
        } else {
          log(`[pre-push] integration tier: not applicable (${item.plan.reason})`);
        }
      }
    }
  };

  if (!needsWork) {
    printKnownHits();
    log(`[pre-push] PASS from cache (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
    return { exitCode: 0, durationMs: Date.now() - startedAt, validated: validations.length, cached: true };
  }

  const lock = await openLock(cacheRoot, { signal, log });
  let failure = null;
  try {
    determineHits();
    printKnownHits();
    await cleanupStaleResources(state, cacheRoot);
    for (const item of items) {
      const { entry, plan } = item;
      const needDocs = entry.tier === 'docs' && item.docsHit === null;
      const needFast = entry.tier === 'full' && item.fastHit === null;
      const needIntegration =
        entry.tier === 'full' && plan.applicable && item.integrationHit === null;
      if (!needDocs && !needFast && !needIntegration) continue;
      let materialized = null;
      let primaryError = null;
      try {
        materialized = materializeWorktree(repoRoot, entry.tip, cacheRoot, extraEnv);
        if (entry.tier === 'docs') {
          state.checks = [];
          const tierStart = Date.now();
          await runDocsTier(state, materialized.dir);
          writeCache(cacheRoot, 'docs', entry.tip, item.docsKey, item.docsScope, {
            durationMs: Date.now() - tierStart,
            checks: state.checks,
          });
          log(`[pre-push] docs contract gate PASS ${entry.tip.slice(0, 12)} (${((Date.now() - tierStart) / 1000).toFixed(1)}s)`);
          continue;
        }
        state.checks = [];
        let fastDuration = 0;
        if (needFast) {
          const tierStart = Date.now();
          try {
            await runFastTier(state, materialized.dir, entry);
            fastDuration = Date.now() - tierStart;
            writeCache(cacheRoot, 'fast', entry.tip, item.fastKey, item.fastScope, {
              durationMs: fastDuration,
              checks: state.checks,
            });
            log(`[pre-push] fast gate PASS ${entry.tip.slice(0, 12)} (${(fastDuration / 1000).toFixed(1)}s)`);
          } catch (error) {
            state.log(`[pre-push] fast gate FAILED for ${entry.tip.slice(0, 12)}`);
            throw error;
          }
        } else if (needIntegration) {
          await installDependencies(state, materialized.dir);
        }
        if (needIntegration) {
          state.checks = [];
          const tierStart = Date.now();
          try {
            const result = await runIntegrationTier(state, materialized.dir, entry, plan);
            const integrationDuration = Date.now() - tierStart;
            writeCache(cacheRoot, 'integration', entry.tip, item.integrationKey, item.integrationScope, {
              durationMs: integrationDuration,
              checks: result.checks,
              coverage: result.coverage,
            });
            log(
              `[pre-push] integration tier PASS ${entry.tip.slice(0, 12)} (${(integrationDuration / 1000).toFixed(1)}s; ${planSummary(plan)})`,
            );
            if (
              typeof result.coverage.dockerLifecycle === 'string' &&
              result.coverage.dockerLifecycle.startsWith('unsupported')
            ) {
              log(
                `[pre-push]   coverage gap recorded: Docker lifecycle ${result.coverage.dockerLifecycle}; CI trusted-lifecycle is authoritative`,
              );
            }
          } catch (error) {
            state.log(`[pre-push] integration tier FAILED for ${entry.tip.slice(0, 12)}`);
            throw error;
          }
        }
      } catch (error) {
        primaryError = error;
      } finally {
        try {
          removeMaterializedWorktree(repoRoot, materialized, extraEnv);
        } catch (error) {
          if (primaryError === null) primaryError = error;
          else log(`[pre-push] warning: ${error instanceof Error ? error.message : 'worktree cleanup error'}`);
        }
      }
      if (primaryError !== null) throw primaryError;
    }
  } catch (error) {
    failure = error;
  } finally {
    lock.release();
  }
  if (failure !== null) throw failure;
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  log(`[pre-push] PASS (${elapsed}s)`);
  return { exitCode: 0, durationMs: Date.now() - startedAt, validated: validations.length, cached: false };
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const cliMain = async () => {
  if (Number(process.versions.node.split('.')[0]) < 20) {
    process.stderr.write(`pre-push: Node.js 20+ is required (found ${process.version})\n`);
    return 1;
  }
  const controller = new AbortController();
  let forced = false;
  const stop = () => {
    if (forced) {
      for (const child of activeChildren) killChildGroup(child, 'SIGKILL');
      process.exit(130);
    }
    forced = true;
    controller.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const input = await readStdin();
    await executePrePush({
      root: path.resolve(import.meta.dirname, '..'),
      input,
      signal: controller.signal,
    });
    return controller.signal.aborted ? 130 : 0;
  } catch (error) {
    if (controller.signal.aborted) {
      process.stderr.write('[pre-push] aborted; no commit was pushed\n');
      return 130;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[pre-push] FAILED: ${message}\n`);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
};

const isMain = () => {
  if (process.argv[1] === undefined) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
};

if (isMain()) {
  process.exitCode = await cliMain();
}
