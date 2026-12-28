import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PrePushError,
  acquireLock,
  cacheRootFor,
  classifyPush,
  collectToolFingerprint,
  computeCacheKey,
  isDocsPath,
  isSecurityPath,
  matchesPathRule,
  parsePrePushInput,
  redactText,
  resetExecutableCache,
  runCommand,
  selectIntegrationPlan,
  executePrePush,
} from './pre-push.mjs';

const sourceRoot = path.resolve(import.meta.dirname, '..');
const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mpph-prepush-tests-'));
process.env.XDG_CACHE_HOME = path.join(tempBase, 'cache');
const repoDirs = [];

test.after(() => {
  fs.rmSync(tempBase, { recursive: true, force: true });
});

const findExecutable = (name, extraDirs = []) => {
  const candidates = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name)),
    ...extraDirs.map((dir) => path.join(dir, name)),
    path.join(os.homedir(), '.bun', 'bin', name),
    path.join(os.homedir(), '.local', 'node', 'bin', name),
    path.join(os.homedir(), '.local', 'bin', name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const candidate of new Set(candidates)) {
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  throw new Error(`missing executable ${name}`);
};

const bunExe = findExecutable('bun');
const nodeDir = path.dirname(findExecutable('node'));

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).trim();

const write = (root, relative, content, mode = 0o644) => {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { mode });
  fs.chmodSync(target, mode);
};

const stubScript = (name, flag, options = {}) => `import fs from 'node:fs';
import path from 'node:path';
const trace = ${JSON.stringify(options.trace ?? '')};
const root = process.cwd();
fs.appendFileSync(trace, ${JSON.stringify(name)} + '\\n');
let readme = '';
try {
  readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
} catch {}
if (${JSON.stringify(flag)} && readme.includes(${JSON.stringify(flag)})) {
  console.error('stub ${name} forced failure');
  process.exit(1);
}
${options.build ? "fs.mkdirSync(path.join(root, 'dist'), { recursive: true });\nfs.writeFileSync(path.join(root, 'dist', 'ok'), 'ok\\n');\n" : ''}${
  options.sealed
    ? "if (readme.includes('FAIL_SEALED')) process.exit(1);\nif (!fs.existsSync(path.join(root, 'dist', 'ok'))) {\n  console.error('stub sealed gate: dist missing');\n  process.exit(1);\n}\n"
    : ''
}`;

const createStubRepo = ({ includeHookInBase = true } = {}) => {
  const dir = fs.mkdtempSync(path.join(tempBase, 'repo-'));
  repoDirs.push(dir);
  const trace = path.join(dir, '..', `${path.basename(dir)}.trace`);
  fs.writeFileSync(trace, '');
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');

  write(dir, 'README.md', 'base\n');
  const packageJson = {
    name: 'stub-prepush',
    private: true,
    packageManager: 'bun@1.3.14',
    scripts: {
      'check:scripts': 'bun scripts/check-package-scripts.mjs',
      'check:deployment': 'bun scripts/check-deployment-contract.mjs',
      'test:scripts': 'node scripts/stub-test-scripts.mjs',
      'lint:ci': 'node scripts/stub-checks.mjs lint',
      build: 'node scripts/stub-checks.mjs build',
      'smoke:totp': 'node scripts/stub-checks.mjs totp',
      test: 'node scripts/stub-related.mjs',
    },
  };
  write(dir, 'package.json', `${JSON.stringify(packageJson, null, 2)}\n`);
  write(dir, 'scripts/check-package-scripts.mjs', stubScript('check-scripts', 'FAIL_CHECK_SCRIPTS', { trace }));
  write(dir, 'scripts/check-deployment-contract.mjs', stubScript('check-deployment', 'FAIL_DEPLOY', { trace }));
  write(dir, 'scripts/stub-test-scripts.mjs', stubScript('test-scripts', 'FAIL_TEST_SCRIPTS', { trace }));
  write(
    dir,
    'scripts/stub-checks.mjs',
    `import fs from 'node:fs';
import path from 'node:path';
const trace = ${JSON.stringify(trace)};
const action = process.argv[2] ?? 'unknown';
const root = process.cwd();
fs.appendFileSync(trace, action + '\\n');
let readme = '';
try {
  readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
} catch {}
const flags = { lint: 'FAIL_LINT', build: 'FAIL_BUILD', totp: 'FAIL_TOTP' };
if (readme.includes(flags[action])) {
  console.error('stub ' + action + ' forced failure');
  process.exit(1);
}
if (action === 'build') {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'ok'), 'ok\\n');
}
`,
  );
  write(dir, 'scripts/check-sealed-enrollment-build.mjs', stubScript('sealed', 'FAIL_SEALED', { trace, sealed: true }));
  write(dir, 'scripts/stub-related.mjs', stubScript('unit-related', 'FAIL_UNIT', { trace }));
  write(
    dir,
    'tools/oxlint/anti-slop/rules/stub.test.ts',
    `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const trace = ${JSON.stringify(trace)};
test('stub anti-slop rule', () => {
  fs.appendFileSync(trace, 'anti-slop\\n');
  let readme = '';
  try {
    readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
  } catch {}
  assert.equal(readme.includes('FAIL_ANTISLOP'), false, 'forced anti-slop failure');
});
`,
  );
  write(dir, 'scripts/pre-push.mjs', fs.readFileSync(path.join(sourceRoot, 'scripts/pre-push.mjs'), 'utf8'));
  write(dir, 'pipeline.adapter.json', fs.readFileSync(path.join(sourceRoot, 'pipeline.adapter.json'), 'utf8'));
  write(dir, 'scripts/install-git-hooks.mjs', fs.readFileSync(path.join(sourceRoot, 'scripts/install-git-hooks.mjs'), 'utf8'));
  if (includeHookInBase) {
    write(dir, '.githooks/pre-push', fs.readFileSync(path.join(sourceRoot, '.githooks/pre-push'), 'utf8'), 0o755);
  }
  const lock = spawnSync(bunExe, ['install', '--lockfile-only', '--no-progress'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...gitEnv, PATH: `${path.dirname(bunExe)}:${nodeDir}:${process.env.PATH ?? ''}` },
  });
  assert.equal(lock.status, 0, `bun lockfile-only failed: ${lock.stderr}${lock.stdout}`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');

  const commit = (files, message, { branch = null, checkout = false } = {}) => {
    const originalBranch = branch === null ? null : branch;
    if (originalBranch !== null) {
      // Create/switch the branch from the current detached/checked-out state.
      const branches = git(dir, 'branch', '--list', originalBranch);
      if (branches.length === 0) git(dir, 'checkout', '-q', '-b', originalBranch);
      else git(dir, 'checkout', '-q', originalBranch);
    }
    for (const [relative, value] of Object.entries(files)) {
      if (typeof value === 'string') write(dir, relative, value);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    const oid = git(dir, 'rev-parse', 'HEAD');
    if (!checkout && originalBranch !== null) git(dir, 'checkout', '-q', 'master');
    return oid;
  };

  return { dir, trace, base, commit };
};

const traceOf = (repo) => fs.readFileSync(repo.trace, 'utf8').split('\n').filter(Boolean);
const cacheFiles = (dir) => {
  const root = cacheRootFor(dir);
  const result = [];
  const visit = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) result.push(full);
    }
  };
  visit(path.join(root, 'cache'));
  return result;
};

let fingerprint = null;
const getFingerprint = () => {
  if (fingerprint === null) fingerprint = collectToolFingerprint(sourceRoot);
  return fingerprint;
};

const runHook = async (repo, input, options = {}) => {
  const logs = [];
  try {
    const result = await executePrePush({
      root: repo.dir,
      input,
      fingerprint: options.fingerprint ?? getFingerprint(),
      log: (line) => logs.push(line),
    });
    return { result, logs, error: null };
  } catch (error) {
    return { result: null, logs, error };
  }
};

const refLine = (localRef, localOid, remoteRef, remoteOid) => `${localRef} ${localOid} ${remoteRef} ${remoteOid}\n`;
const zero = '0'.repeat(40);

test('pre-push input parser rejects malformed lines and accepts deletions and multiple refs', () => {
  const oid = 'a'.repeat(40);
  const refs = parsePrePushInput(
    `${refLine('refs/heads/a', oid, 'refs/heads/a', zero)}${refLine('refs/tags/v1', oid, 'refs/tags/v1', zero)}`,
  );
  assert.equal(refs.length, 2);
  assert.throws(() => parsePrePushInput('refs/heads/a not-an-oid refs/heads/a 0'), PrePushError);
  assert.throws(() => parsePrePushInput('refs/heads/a abc def'), PrePushError);
  assert.throws(() => parsePrePushInput('heads/a ' + oid + ' heads/a 0'), PrePushError);
});

test('docs path classifier matches the workflow documentation class', () => {
  const docsExamples = [
    'README.md',
    'SPEC.md',
    'ARCHITECTURE.md',
    'ROADMAP.md',
    'DEVELOPMENT.md',
    'AGENTS.md',
    'roadmap.json',
    'LICENSE',
    'docs/deployment.md',
    'docs/engineering/anti-slop.md',
    '.github/FUNDING.yml',
    '.vscode/settings.json',
  ];
  for (const entry of docsExamples) assert.equal(isDocsPath(entry), true, `${entry} should be docs`);
  for (const entry of ['src/main.ts', 'package.json', 'Caddyfile.logging', '.githooks/pre-push', 'scripts/pre-push.mjs']) {
    assert.equal(isDocsPath(entry), false, `${entry} should not be docs`);
  }
});

test('security classifier reads prepush_security_paths and ignores boundary-only paths', () => {
  const adapter = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'pipeline.adapter.json'), 'utf8'));
  const prepush = adapter.prepush_security_paths;
  assert.equal(prepush.length, 22);
  for (const entry of prepush) {
    const sample = entry.includes('**') ? entry.replace('**', 'sample.ts') : entry;
    assert.equal(isSecurityPath(sample), true, `${entry} (${sample}) should be security`);
  }
  const boundaryOnly = [
    'package.json',
    'bun.lock',
    'tsconfig.json',
    'tsconfig.build.json',
    'jest.config.json',
    'fs-helper/Cargo.toml',
    'src/extensions/demo.ts',
    '.githooks/pre-push',
    'scripts/gates.sh',
    'pipeline.adapter.json',
    'scripts/pre-push.mjs',
    'docker-compose.override.yml',
    'Caddyfile.dev',
    'src/db/other.ts',
  ];
  for (const entry of boundaryOnly) {
    assert.equal(isSecurityPath(entry), false, `${entry} should not be security per prepush list`);
  }
});

test('path rules keep historical startsWith/equality semantics including multiline and unicode, and prepush is covered by boundary', () => {
  const adapter = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'pipeline.adapter.json'), 'utf8'));
  const rules = adapter.prepush_security_paths;
  const oldMatches = (candidate) => {
    for (const rule of rules) {
      if (rule.endsWith('/**')) {
        if (candidate.startsWith(rule.slice(0, -2))) return true;
      } else if (candidate === rule) {
        return true;
      }
    }
    return false;
  };
  const samples = [
    'src/auth/a.ts',
    'src/auth/nested/x.ts',
    'src/auth/line\nbreak.ts',
    'src/users/ü/日本.ts',
    'src/auth',
    'src/authx/a.ts',
    'src/db/schema.ts',
    'src/db/schema.ts.bak',
    'src/db/other.ts',
    'drizzle/0001/x.sql',
    'Caddyfile',
    'Caddyfile.logging',
    'package.json',
    'prepare/src/auth/x.ts',
  ];
  for (const candidate of samples) {
    assert.equal(isSecurityPath(candidate), oldMatches(candidate), JSON.stringify(candidate));
  }
  assert.throws(() => matchesPathRule('src/*.ts', 'src/a.ts'), PrePushError);
  assert.throws(() => matchesPathRule('/src/auth/**', 'src/auth/a.ts'), PrePushError);
  const globToRegExp = (glob) => {
    let pattern = '';
    for (let i = 0; i < glob.length; i += 1) {
      const ch = glob[i];
      if (ch === '*') {
        if (glob[i + 1] === '*') {
          i += 1;
          pattern += glob[i + 1] === '/' ? ((i += 1), '(?:.*/)?') : '.*';
        } else {
          pattern += '[^/]*';
        }
      } else if (ch === '?') {
        pattern += '[^/]';
      } else {
        pattern += ch.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
      }
    }
    return new RegExp(`^${pattern}$`, 'u');
  };
  for (const entry of adapter.prepush_security_paths) {
    const covered = adapter.boundary_paths.some((boundary) => {
      if (entry.endsWith('/**')) {
        return (
          boundary === entry ||
          (boundary.endsWith('/**') && entry.slice(0, -2).startsWith(boundary.slice(0, -2)))
        );
      }
      return globToRegExp(boundary).test(entry);
    });
    assert.equal(covered, true, `${entry} must be covered by boundary_paths`);
  }
});

test('docs-only branch update runs only docs contract checks, ignores dirty tree and HEAD!=tip, and caches by OID', async () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'docs update\n' }, 'docs change', { branch: 'feature/docs' });
  assert.notEqual(git(repo.dir, 'rev-parse', 'HEAD'), tip);
  write(repo.dir, 'dirty-untracked.ts', 'not committed\n');
  fs.appendFileSync(path.join(repo.dir, 'README.md'), 'dirty local edit\n');

  const input = refLine('refs/heads/feature/docs', tip, 'refs/heads/feature/docs', repo.base);
  const first = await runHook(repo, input);
  assert.equal(first.error, null, first.error?.message);
  assert.equal(first.result.exitCode, 0);
  assert.deepEqual(traceOf(repo), ['check-scripts', 'check-deployment']);
  assert.ok(cacheFiles(repo.dir).some((file) => file.includes(`${path.sep}docs${path.sep}`)));
  assert.match(first.logs.join('\n'), /docs contract gate PASS/u);

  const second = await runHook(repo, input);
  assert.equal(second.error, null, second.error?.message);
  assert.deepEqual(traceOf(repo), ['check-scripts', 'check-deployment']);
  assert.match(second.logs.join('\n'), /docs contract gate: cache hit/u);
  assert.match(second.logs.join('\n'), /PASS from cache/u);
});

test('failing docs contract rejects the push and never writes a cache entry', async () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'FAIL_DEPLOY docs\n' }, 'bad docs', { branch: 'feature/docs' });
  const input = refLine('refs/heads/feature/docs', tip, 'refs/heads/feature/docs', repo.base);
  const result = await runHook(repo, input);
  assert.ok(result.error instanceof PrePushError);
  assert.match(result.error.message, /deployment contract failed/u);
  assert.deepEqual(traceOf(repo), ['check-scripts', 'check-deployment']);
  assert.deepEqual(cacheFiles(repo.dir), []);
});

test('new branch takes the full fast gate (not the docs fast path), caches successes and ignores HEAD', async () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'docs update for new branch\n' }, 'new branch docs', {
    branch: 'feature/new',
  });
  const input = refLine('refs/heads/feature/new', tip, 'refs/heads/feature/new', zero);
  const first = await runHook(repo, input);
  assert.equal(first.error, null, first.error?.message);
  const trace = traceOf(repo);
  for (const expected of [
    'check-scripts',
    'check-deployment',
    'test-scripts',
    'anti-slop',
    'lint',
    'build',
    'sealed',
    'totp',
  ]) {
    assert.ok(trace.includes(expected), `expected full gate step ${expected} in ${trace.join(',')}`);
  }
  assert.ok(!trace.includes('unit-related'), 'no src files changed so related unit tests are not applicable');
  assert.match(first.logs.join('\n'), /new branch/u);
  assert.match(first.logs.join('\n'), /integration tier: not applicable/u);
  assert.ok(cacheFiles(repo.dir).some((file) => file.includes(`${path.sep}fast${path.sep}`)));

  const before = traceOf(repo);
  const second = await runHook(repo, input);
  assert.equal(second.error, null, second.error?.message);
  assert.deepEqual(traceOf(repo), before);
  assert.match(second.logs.join('\n'), /fast gate: cache hit/u);
  assert.match(second.logs.join('\n'), /PASS from cache/u);
});

test('failing fast gate rejects the push and does not cache the failure', async () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'FAIL_LINT new branch\n' }, 'failing lint', { branch: 'feature/bad-lint' });
  const input = refLine('refs/heads/feature/bad-lint', tip, 'refs/heads/feature/bad-lint', zero);
  const result = await runHook(repo, input);
  assert.ok(result.error instanceof PrePushError);
  assert.match(result.error.message, /lint \(typecheck \+ oxlint \+ biome \+ sealed source\) failed/u);
  assert.ok(traceOf(repo).includes('lint'));
  assert.deepEqual(cacheFiles(repo.dir), []);
});

test('tags, mixed refs, security-sensitive and unknown paths force conservative full fallback', () => {
  const repo = createStubRepo();
  const docsTip = repo.commit({ 'README.md': 'tag docs\n' }, 'tag docs', { branch: 'feature/tag' });
  git(repo.dir, 'tag', '-a', 'v1.0.0', '-m', 'tag', docsTip);
  const tagOid = git(repo.dir, 'rev-parse', 'v1.0.0');
  const tagClassified = classifyPush({
    root: repo.dir,
    refs: [
      {
        localRef: 'refs/tags/v1.0.0',
        localOid: tagOid,
        remoteRef: 'refs/tags/v1.0.0',
        remoteOid: zero,
      },
    ],
  });
  const tagEntry = tagClassified.validations[0];
  assert.equal(tagEntry.tip, docsTip);
  assert.equal(tagEntry.tier, 'full');
  assert.equal(tagEntry.fullIntegration, true);
  assert.ok(tagEntry.reasons.includes('tag push'));
  const tagPlan = selectIntegrationPlan(tagEntry);
  assert.equal(tagPlan.applicable, true);
  assert.equal(tagPlan.migration, true);
  assert.equal(tagPlan.e2eMode, 'all');
  assert.equal(tagPlan.rust, true);
  assert.equal(tagPlan.docker, true);

  const mixedTip = repo.commit({ 'README.md': 'another docs\n' }, 'mixed docs', { branch: 'feature/mixed' });
  const mixed = classifyPush({
    root: repo.dir,
    refs: [
      {
        localRef: 'refs/heads/feature/tag',
        localOid: docsTip,
        remoteRef: 'refs/heads/feature/tag',
        remoteOid: repo.base,
      },
      {
        localRef: 'refs/heads/feature/mixed',
        localOid: mixedTip,
        remoteRef: 'refs/heads/feature/mixed',
        remoteOid: repo.base,
      },
    ],
  });
  assert.equal(mixed.validations.length, 2);
  for (const entry of mixed.validations) {
    assert.equal(entry.tier, 'full');
    assert.equal(entry.fullIntegration, true);
    assert.ok(entry.reasons.includes('mixed reference push'));
    assert.equal(selectIntegrationPlan(entry).e2eMode, 'all');
  }

  const securityTip = repo.commit({ 'src/auth/security.ts': 'export const secure = true;\n' }, 'auth change', {
    branch: 'feature/auth',
  });
  const security = classifyPush({
    root: repo.dir,
    refs: [
      {
        localRef: 'refs/heads/feature/auth',
        localOid: securityTip,
        remoteRef: 'refs/heads/feature/auth',
        remoteOid: repo.base,
      },
    ],
  }).validations[0];
  assert.equal(security.tier, 'full');
  assert.equal(security.security, true);
  assert.equal(security.fullIntegration, true);
  assert.ok(security.reasons.includes('security-sensitive change'));
  const securityPlan = selectIntegrationPlan(security);
  assert.equal(securityPlan.e2eMode, 'all');
  assert.equal(securityPlan.migration, true);
  assert.equal(securityPlan.rust, false);
  assert.equal(securityPlan.docker, true);

  const unknownTip = repo.commit({ 'mystery-file.bin': 'unknown\n' }, 'unknown path', {
    branch: 'feature/unknown',
  });
  const unknown = classifyPush({
    root: repo.dir,
    refs: [
      {
        localRef: 'refs/heads/feature/unknown',
        localOid: unknownTip,
        remoteRef: 'refs/heads/feature/unknown',
        remoteOid: repo.base,
      },
    ],
  }).validations[0];
  assert.equal(unknown.tier, 'full');
  assert.equal(unknown.fullIntegration, true);
  assert.ok(unknown.reasons.includes('unknown path class'));
  assert.equal(selectIntegrationPlan(unknown).e2eMode, 'all');

  const masterDocsTip = repo.commit({ 'README.md': 'master docs\n' }, 'master docs', { branch: 'feature/master-docs' });
  const masterDocs = classifyPush({
    root: repo.dir,
    refs: [
      {
        localRef: 'refs/heads/feature/master-docs',
        localOid: masterDocsTip,
        remoteRef: 'refs/heads/master',
        remoteOid: repo.base,
      },
    ],
  }).validations[0];
  assert.equal(masterDocs.tier, 'full');
  assert.equal(masterDocs.targetsMaster, true);
  assert.equal(masterDocs.fullIntegration, true);
  assert.ok(masterDocs.reasons.includes('push targets master'));
  const masterPlan = selectIntegrationPlan(masterDocs);
  assert.equal(masterPlan.applicable, true);
  assert.equal(masterPlan.migration, true);
  assert.equal(masterPlan.e2eMode, 'all');
  assert.equal(masterPlan.rust, true);
  assert.equal(masterPlan.docker, true);
});

test('cache key includes immutable OID, scope, hook/script hash, platform, tier and tool versions', () => {
  const baseFingerprint = {
    platform: 'linux',
    arch: 'arm64',
    nodeVersion: 'v22.20.0',
    nodeExecutable: '/opt/node',
    bunVersion: '1.3.14',
    rustcVersion: 'rustc 1.85.0',
    cargoVersion: 'cargo 1.85.0',
    dockerClientVersion: 'Docker version x',
    dockerServerVersion: '29.9.3',
    dockerMemoryLimitSupported: false,
    postgresImageId: 'sha256:abc',
  };
  const baseArgs = {
    tier: 'fast',
    oid: 'a'.repeat(40),
    fingerprint: baseFingerprint,
    hookHash: 'hook1',
    scope: 'scope1',
  };
  const key = computeCacheKey(baseArgs);
  assert.equal(key, computeCacheKey({ ...baseArgs }));
  const variants = [
    { ...baseArgs, oid: 'b'.repeat(40) },
    { ...baseArgs, tier: 'integration' },
    { ...baseArgs, scope: 'scope2' },
    { ...baseArgs, hookHash: 'hook2' },
    { ...baseArgs, fingerprint: { ...baseFingerprint, bunVersion: '1.3.15' } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, nodeVersion: 'v22.21.0' } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, platform: 'darwin' } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, arch: 'amd64' } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, dockerMemoryLimitSupported: true } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, postgresImageId: 'sha256:def' } },
    { ...baseArgs, fingerprint: { ...baseFingerprint, rustcVersion: 'rustc 1.86.0' } },
  ];
  for (const variant of variants) assert.notEqual(computeCacheKey(variant), key);
});

test('lock prevents concurrent validation and recovers stale locks', async () => {
  const dir = fs.mkdtempSync(path.join(tempBase, 'lock-'));
  const lock1 = await acquireLock(dir, { timeoutMs: 500 });
  await assert.rejects(acquireLock(dir, { timeoutMs: 100 }), /already running/u);
  lock1.release();
  fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));
  const lock2 = await acquireLock(dir, { timeoutMs: 500 });
  lock2.release();
  assert.equal(fs.existsSync(path.join(dir, 'lock.json')), false);
});

test('dispatcher + tracked shim execute the orchestrator end-to-end from a subdirectory', () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'dispatcher docs\n' }, 'dispatcher docs', { branch: 'feature/dispatcher' });
  const install = spawnSync(process.execPath, [path.join(sourceRoot, 'scripts/install-git-hooks.mjs'), '--install'], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: gitEnv,
  });
  assert.equal(install.status, 0, install.stderr);
  const subdir = path.join(repo.dir, 'sub', 'dir');
  fs.mkdirSync(subdir, { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'dirty-local.txt'), 'dirty\n');
  const hookCache = fs.mkdtempSync(path.join(tempBase, 'hook-cache-'));
  const result = spawnSync(
    path.join(repo.dir, '.git', 'hooks', 'pre-push'),
    ['origin', 'file:///tmp/remote.git'],
    {
      cwd: subdir,
      input: refLine('refs/heads/feature/dispatcher', tip, 'refs/heads/feature/dispatcher', repo.base),
      encoding: 'utf8',
      env: {
        ...gitEnv,
        XDG_CACHE_HOME: hookCache,
        PATH: `${nodeDir}:${path.dirname(bunExe)}:${process.env.PATH ?? ''}`,
      },
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(traceOf(repo), ['check-scripts', 'check-deployment']);
  assert.match(result.stderr, /docs contract gate PASS/u);
});

test('a target commit predating the tracked hook is rejected closed before validation', async () => {
  const repo = createStubRepo({ includeHookInBase: false });
  const baseNoHook = repo.base;
  const tip = (() => {
    write(repo.dir, '.githooks/pre-push', fs.readFileSync(path.join(sourceRoot, '.githooks/pre-push'), 'utf8'), 0o755);
    git(repo.dir, 'add', '-A');
    git(repo.dir, 'commit', '-q', '-m', 'add hook');
    return git(repo.dir, 'rev-parse', 'HEAD');
  })();
  assert.notEqual(tip, baseNoHook);
  const input = refLine('refs/heads/main', baseNoHook, 'refs/heads/main', tip);
  const result = await runHook(repo, input);
  assert.ok(result.error instanceof PrePushError);
  assert.match(result.error.message, /lacks \.githooks\/pre-push/u);
  assert.deepEqual(traceOf(repo), []);
});

test('tracked shim fails clearly when the orchestrator script is missing', () => {
  const dir = fs.mkdtempSync(path.join(tempBase, 'shim-'));
  git(dir, 'init', '-q', '-b', 'master');
  write(dir, '.githooks/pre-push', fs.readFileSync(path.join(sourceRoot, '.githooks/pre-push'), 'utf8'), 0o755);
  const result = spawnSync(path.join(dir, '.githooks/pre-push'), ['origin', 'url'], {
    cwd: dir,
    input: '',
    encoding: 'utf8',
    env: {
      ...gitEnv,
      PATH: `${nodeDir}:${process.env.PATH ?? ''}`,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing .*scripts\/pre-push\.mjs/u);
  assert.match(result.stderr, /refusing to skip validation/u);
});

test('redaction removes database credentials, bearer tokens and secret key/value pairs', () => {
  const text = [
    'connect postgresql://minepanel_app:s3cr3t-pass@127.0.0.1:5432/minepanel_app failed',
    'DATABASE_URL=postgres://owner:ownerpass@127.0.0.1:55432/owner',
    'Authorization: Bearer abc123.def-456_ghi',
    'password=hunter2 token: tok123 JWT_SECRET=supersecret',
    'unparseable postgresql://[bad',
  ].join('\n');
  const redacted = redactText(text);
  for (const secret of ['s3cr3t-pass', 'ownerpass', 'abc123', 'hunter2', 'tok123', 'supersecret']) {
    assert.equal(redacted.includes(secret), false, `${secret} leaked in: ${redacted}`);
  }
  assert.match(redacted, /postgresql:\/\/\[redacted\]@127\.0\.0\.1:5432\/minepanel_app/u);
  assert.match(redacted, /Authorization: Bearer \[redacted\]/u);
  assert.match(redacted, /password=\[redacted\]/u);
  assert.match(redacted, /token: \[redacted\]/u);
});

test('runCommand settles within a bounded deadline when a grandchild keeps stdio open', async () => {
  const dir = fs.mkdtempSync(path.join(tempBase, 'timeout-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  const script = path.join(dir, 'stubborn.mjs');
  fs.writeFileSync(
    script,
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
});
fs.writeFileSync(process.env.GRANDCHILD_PID_FILE, String(grandchild.pid));
grandchild.unref();
setInterval(() => {}, 1000);
`,
  );
  const startedAt = Date.now();
  const result = await runCommand(process.execPath, [script], {
    cwd: dir,
    env: { ...process.env, GRANDCHILD_PID_FILE: pidFile },
    timeoutMs: 500,
  });
  const elapsed = Date.now() - startedAt;
  try {
    process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
  } catch {}
  assert.equal(result.timedOut, true);
  assert.equal(result.aborted, false);
  assert.notEqual(result.status, 0);
  assert.ok(elapsed >= 500, `settled before the timeout: ${elapsed}ms`);
  assert.ok(elapsed < 8_000, `settled past the bounded drain deadline: ${elapsed}ms`);
});

test('integration plan selection maps changed path classes to tiers', () => {
  const entry = (paths, overrides = {}) => ({
    tier: 'full',
    fullIntegration: false,
    targetsMaster: false,
    isTag: false,
    reasons: [],
    changedPaths: paths,
    ...overrides,
  });
  const docsPaths = selectIntegrationPlan(entry(['README.md', 'docs/deployment.md']));
  assert.equal(docsPaths.applicable, false);
  assert.equal(docsPaths.e2eMode, 'none');

  const db = selectIntegrationPlan(entry(['drizzle/0012_add_table.sql']));
  assert.equal(db.applicable, true);
  assert.equal(db.migration, true);
  assert.equal(db.e2eMode, 'related');
  assert.equal(db.rust, false);
  assert.equal(db.docker, true);

  const rust = selectIntegrationPlan(entry(['fs-helper/src/lib.rs']));
  assert.equal(rust.applicable, true);
  assert.equal(rust.rust, true);
  assert.equal(rust.migration, false);
  assert.equal(rust.e2eMode, 'none');
  assert.equal(rust.docker, false);

  const tooling = selectIntegrationPlan(entry(['scripts/pre-push.mjs']));
  assert.equal(tooling.applicable, true);
  assert.equal(tooling.migration, true);
  assert.equal(tooling.e2eMode, 'related');
  assert.equal(tooling.rust, false);
  assert.equal(tooling.docker, false);

  const docsTier = selectIntegrationPlan(entry(['README.md'], { tier: 'docs' }));
  assert.equal(docsTier.applicable, false);
  assert.equal(docsTier.reason, 'docs-only fast path');
});

test('stale temporary worktrees and disposable PostgreSQL containers are cleaned before validation', async () => {
  const repo = createStubRepo();
  const tip = repo.commit({ 'README.md': 'stale cleanup docs\n' }, 'stale cleanup', { branch: 'feature/cleanup' });

  const cacheRoot = cacheRootFor(repo.dir);
  const staleDir = path.join(cacheRoot, 'tmp', 'wt-stale-test');
  fs.mkdirSync(path.dirname(staleDir), { recursive: true });
  git(repo.dir, 'worktree', 'add', '--detach', '-q', staleDir, repo.base);
  assert.equal(fs.existsSync(staleDir), true);

  const binDir = fs.mkdtempSync(path.join(tempBase, 'docker-bin-'));
  const dockerTrace = path.join(binDir, 'docker.trace');
  fs.writeFileSync(dockerTrace, '');
  const dockerStub = path.join(binDir, 'docker');
  fs.writeFileSync(
    dockerStub,
    `#!/usr/bin/env bash
case "$1" in
  ps) printf 'mpph-prepush-stale|999999\\n' ;;
  rm) printf 'rm %s\\n' "$*" >> ${JSON.stringify(dockerTrace)} ;;
esac
`,
    { mode: 0o755 },
  );
  fs.chmodSync(dockerStub, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
  resetExecutableCache();
  try {
    const result = await runHook(repo, refLine('refs/heads/feature/cleanup', tip, 'refs/heads/feature/cleanup', repo.base), {
      fingerprint: { ...getFingerprint(), dockerServerVersion: '29.9.3' },
    });
    assert.equal(result.error, null, result.error?.message);
    assert.equal(result.result.exitCode, 0);
    const logs = result.logs.join('\n');
    assert.match(logs, /cleaning stale temporary worktree/u);
    assert.match(logs, /cleaning stale disposable PostgreSQL container mpph-prepush-stale/u);
    assert.equal(fs.existsSync(staleDir), false);
    assert.match(fs.readFileSync(dockerTrace, 'utf8'), /rm -f -v mpph-prepush-stale/u);
  } finally {
    resetExecutableCache();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});
