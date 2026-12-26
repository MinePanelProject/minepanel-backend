import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DISPATCHER_MARKER, dispatcherContent } from './install-git-hooks.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const installer = path.join(repoRoot, 'scripts', 'install-git-hooks.mjs');
const tempDirs = [];

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv });

const writeFile = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
};

const createRepo = ({ withTrackedHook = true } = {}) => {
  const dir = makeTempDir('mpph-hooks-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  writeFile(path.join(dir, 'README.md'), 'base\n');
  writeFile(path.join(dir, 'scripts', 'pre-push.mjs'), '// stub orchestrator\n');
  if (withTrackedHook) {
    writeFile(
      path.join(dir, '.githooks', 'pre-push'),
      '#!/usr/bin/env bash\nset -euo pipefail\ncat >/dev/null\n',
      0o755,
    );
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return { dir, base: git(dir, 'rev-parse', 'HEAD').trim() };
};

const runInstaller = (cwd, args = [], extraEnv = {}) =>
  spawnSync(process.execPath, [installer, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...gitEnv, ...extraEnv },
  });

const runDispatcher = (repo, cwd, input, extraEnv = {}) =>
  spawnSync(path.join(repo, '.git', 'hooks', 'pre-push'), ['origin', 'file:///tmp/remote.git'], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...gitEnv, ...extraEnv },
  });

test('installer is idempotent, worktree-aware and leaves unrelated sample hooks intact', () => {
  const repo = createRepo();
  const sample = path.join(repo.dir, '.git', 'hooks', 'pre-commit.sample');
  fs.writeFileSync(sample, 'sample\n');

  const before = runInstaller(repo.dir, ['--check']);
  assert.equal(before.status, 1);
  assert.match(before.stderr, /dispatcher missing/u);

  const first = runInstaller(repo.dir, ['--install']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pre-push dispatcher installed/u);
  const hookPath = path.join(repo.dir, '.git', 'hooks', 'pre-push');
  const content = fs.readFileSync(hookPath, 'utf8');
  assert.equal(content, dispatcherContent());
  assert.match(content, /minepanel-managed-hook: pre-push v1/u);
  assert.equal(fs.statSync(hookPath).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(sample, 'utf8'), 'sample\n');

  const second = runInstaller(repo.dir, ['--install']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already installed/u);
  assert.equal(fs.readFileSync(hookPath, 'utf8'), content);

  const check = runInstaller(repo.dir, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  fs.mkdirSync(path.join(repo.dir, 'nested', 'deeper'), { recursive: true });
  const subdirCheck = runInstaller(path.join(repo.dir, 'nested', 'deeper'), ['--check']);
  assert.equal(subdirCheck.status, 0, subdirCheck.stderr);

  // Linked worktree shares the common hooks dispatcher and resolves its own root.
  const linked = makeTempDir('mpph-hooks-wt-');
  fs.rmSync(linked, { recursive: true, force: true });
  git(repo.dir, 'worktree', 'add', '-q', '-b', 'feature', linked, repo.base);
  const linkedCheck = runInstaller(linked, ['--check']);
  assert.equal(linkedCheck.status, 0, linkedCheck.stderr);
  const linkedInstall = runInstaller(linked, ['--install']);
  assert.equal(linkedInstall.status, 0, linkedInstall.stderr);
  assert.match(linkedInstall.stdout, /already installed/u);
});

test('dispatcher invokes the tracked hook with args and stdin from a subdirectory', () => {
  const repo = createRepo();
  const trace = path.join(makeTempDir('mpph-hooks-trace-'), 'trace.txt');
  writeFile(
    path.join(repo.dir, '.githooks', 'pre-push'),
    '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'%s|%s\\n\' "$1" "$(pwd)" >> "$TRACE_FILE"\ncat >> "$TRACE_FILE"\n',
    0o755,
  );
  git(repo.dir, 'add', '-A');
  git(repo.dir, 'commit', '-q', '-m', 'hook');
  assert.equal(runInstaller(repo.dir, ['--install']).status, 0);
  const subdir = path.join(repo.dir, 'a', 'b');
  fs.mkdirSync(subdir, { recursive: true });
  const input = 'refs/heads/main 0123456789012345678901234567890123456789 refs/heads/main 0000000000000000000000000000000000000000\n';
  const result = runDispatcher(repo.dir, subdir, input, { TRACE_FILE: trace });
  assert.equal(result.status, 0, result.stderr);
  const traceText = fs.readFileSync(trace, 'utf8');
  assert.match(traceText, /^origin\|/u);
  assert.match(traceText, /0123456789012345678901234567890123456789/u);
});

test('existing unrelated pre-push hook is preserved and chained with replayed stdin', () => {
  const repo = createRepo();
  const trace = path.join(makeTempDir('mpph-hooks-trace-'), 'trace.txt');
  const legacyPath = path.join(repo.dir, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  writeFile(
    legacyPath,
    '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'legacy\\n\' >> "$TRACE_FILE"\ncat >> "$TRACE_FILE"\n',
    0o755,
  );
  const legacyContent = fs.readFileSync(legacyPath, 'utf8');
  writeFile(
    path.join(repo.dir, '.githooks', 'pre-push'),
    '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'tracked\\n\' >> "$TRACE_FILE"\ncat >> "$TRACE_FILE"\n',
    0o755,
  );
  git(repo.dir, 'add', '-A');
  git(repo.dir, 'commit', '-q', '-m', 'tracked hook');

  const install = runInstaller(repo.dir, ['--install']);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /preserved existing pre-push hook/u);
  const backup = path.join(repo.dir, '.git', 'hooks', 'pre-push.pre-minepanel-legacy');
  assert.equal(fs.readFileSync(backup, 'utf8'), legacyContent);
  assert.match(fs.readFileSync(legacyPath, 'utf8'), /minepanel-managed-hook/u);

  const second = runInstaller(repo.dir, ['--install']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(backup, 'utf8'), legacyContent);
  assert.equal(fs.readdirSync(path.join(repo.dir, '.git', 'hooks')).filter((f) => f.startsWith('pre-push.pre-minepanel-')).length, 1);

  const input = 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 2222222222222222222222222222222222222222\n';
  const result = runDispatcher(repo.dir, repo.dir, input, { TRACE_FILE: trace });
  assert.equal(result.status, 0, result.stderr);
  const traceText = fs.readFileSync(trace, 'utf8');
  assert.equal(traceText.split(input).length - 1, 2, 'both hooks received the full stdin payload');
  assert.ok(traceText.indexOf('legacy\n') < traceText.indexOf('tracked\n'));

  // A failing preserved hook blocks the tracked hook.
  fs.writeFileSync(trace, '');
  writeFile(backup, '#!/usr/bin/env bash\nexit 7\n', 0o755);
  const failing = runDispatcher(repo.dir, repo.dir, input, { TRACE_FILE: trace });
  assert.equal(failing.status, 7);
  assert.equal(fs.readFileSync(trace, 'utf8'), '');
});

test('dispatcher fails closed when the tracked hook is missing or not executable', () => {
  const repo = createRepo({ withTrackedHook: false });
  const install = runInstaller(repo.dir, ['--install']);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /will fail closed/u);
  const check = runInstaller(repo.dir, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /\.githooks\/pre-push is missing/u);

  const input = 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000\n';
  const result = runDispatcher(repo.dir, repo.dir, input);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing or not executable/u);
  assert.match(result.stderr, /Refusing to skip validation/u);

  const tracked = path.join(repo.dir, '.githooks', 'pre-push');
  writeFile(tracked, '#!/usr/bin/env bash\nexit 0\n', 0o644);
  const notExecutable = runDispatcher(repo.dir, repo.dir, input);
  assert.equal(notExecutable.status, 1);
  assert.match(notExecutable.stderr, /missing or not executable/u);
  fs.chmodSync(tracked, 0o755);
  const ok = runDispatcher(repo.dir, repo.dir, input);
  assert.equal(ok.status, 0, ok.stderr);
});

test('installer refuses to overwrite an existing core.hooksPath (local or global) and non-repo dirs', () => {
  const repo = createRepo();
  git(repo.dir, 'config', 'core.hooksPath', '.githooks');
  const refused = runInstaller(repo.dir, ['--install']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /core\.hooksPath is set/u);
  assert.equal(git(repo.dir, 'config', '--get', 'core.hooksPath').trim(), '.githooks');
  assert.equal(fs.existsSync(path.join(repo.dir, '.git', 'hooks', 'pre-push')), false);

  const home = makeTempDir('mpph-hooks-home-');
  fs.writeFileSync(path.join(home, '.gitconfig'), '[core]\n\thooksPath = /tmp/global-hooks\n');
  const repo2 = createRepo();
  const global = runInstaller(repo2.dir, ['--install'], { HOME: home, GIT_CONFIG_NOSYSTEM: '1' });
  assert.equal(global.status, 1);
  assert.match(global.stderr, /core\.hooksPath is set/u);
  assert.match(global.stderr, /global|\.gitconfig/u);
  assert.match(fs.readFileSync(path.join(home, '.gitconfig'), 'utf8'), /\/tmp\/global-hooks/u);

  const notRepo = makeTempDir('mpph-hooks-nonrepo-');
  const noGit = runInstaller(notRepo, ['--install']);
  assert.equal(noGit.status, 1);
  assert.match(noGit.stderr, /not inside a git working tree/u);
});

test('marker is stable and dispatcher chains only the canonical legacy hook', () => {
  assert.equal(DISPATCHER_MARKER, '# minepanel-managed-hook: pre-push v1');
  const content = dispatcherContent();
  assert.match(content, /pre-push\.pre-minepanel-legacy/u);
  assert.doesNotMatch(content, /pre-push\.pre-minepanel-\*/u);
  assert.match(content, /Refusing to skip validation/u);
});

test('only the newest legacy hook is chained; older preserved hooks are archived', () => {
  const repo = createRepo();
  const trace = path.join(makeTempDir('mpph-hooks-trace-'), 'trace.txt');
  const hooksDir = path.join(repo.dir, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const legacyPath = path.join(hooksDir, 'pre-push');
  writeFile(
    legacyPath,
    '#!/usr/bin/env bash\nprintf \'legacy-a\\n\' >> "$TRACE_FILE"\ncat >/dev/null\n',
    0o755,
  );
  writeFile(
    path.join(repo.dir, '.githooks', 'pre-push'),
    '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'tracked\\n\' >> "$TRACE_FILE"\ncat >/dev/null\n',
    0o755,
  );
  git(repo.dir, 'add', '-A');
  git(repo.dir, 'commit', '-q', '-m', 'tracked hook');

  const first = runInstaller(repo.dir, ['--install']);
  assert.equal(first.status, 0, first.stderr);
  const canonical = path.join(hooksDir, 'pre-push.pre-minepanel-legacy');
  assert.match(fs.readFileSync(canonical, 'utf8'), /legacy-a/u);

  // A different unmanaged hook appears later: both must not be chained.
  writeFile(
    legacyPath,
    '#!/usr/bin/env bash\nprintf \'legacy-b\\n\' >> "$TRACE_FILE"\ncat >/dev/null\n',
    0o755,
  );
  const second = runInstaller(repo.dir, ['--install']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /archived legacy hook\(s\): pre-push\.pre-minepanel-legacy-/u);
  assert.match(fs.readFileSync(canonical, 'utf8'), /legacy-b/u);
  const archived = fs.readdirSync(hooksDir).filter((f) => f.startsWith('pre-push.pre-minepanel-legacy-'));
  assert.equal(archived.length, 1);
  assert.match(fs.readFileSync(path.join(hooksDir, archived[0]), 'utf8'), /legacy-a/u);

  const input = 'refs/heads/main 3333333333333333333333333333333333333333 refs/heads/main 4444444444444444444444444444444444444444\n';
  const result = runDispatcher(repo.dir, repo.dir, input, { TRACE_FILE: trace });
  assert.equal(result.status, 0, result.stderr);
  const traceText = fs.readFileSync(trace, 'utf8');
  assert.match(traceText, /legacy-b/u);
  assert.equal(traceText.includes('legacy-a'), false, `archived legacy hook must not run: ${traceText}`);
  assert.match(traceText, /tracked/u);
});

test('a non-executable preserved legacy hook is ignored instead of failing every push', () => {
  const repo = createRepo();
  const trace = path.join(makeTempDir('mpph-hooks-trace-'), 'trace.txt');
  const hooksDir = path.join(repo.dir, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  writeFile(path.join(hooksDir, 'pre-push'), '#!/usr/bin/env bash\nexit 9\n', 0o644);
  writeFile(
    path.join(repo.dir, '.githooks', 'pre-push'),
    '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'tracked\\n\' >> "$TRACE_FILE"\ncat >/dev/null\n',
    0o755,
  );
  git(repo.dir, 'add', '-A');
  git(repo.dir, 'commit', '-q', '-m', 'tracked hook');

  const install = runInstaller(repo.dir, ['--install']);
  assert.equal(install.status, 0, install.stderr);
  const canonical = path.join(hooksDir, 'pre-push.pre-minepanel-legacy');
  assert.equal(fs.statSync(canonical).mode & 0o111, 0);

  const input = 'refs/heads/main 5555555555555555555555555555555555555555 refs/heads/main 6666666666666666666666666666666666666666\n';
  const result = runDispatcher(repo.dir, repo.dir, input, { TRACE_FILE: trace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /ignoring non-executable preserved legacy hook/u);
  assert.match(fs.readFileSync(trace, 'utf8'), /tracked/u);
});

test('a dangling pre-push symlink is preserved as the legacy hook instead of being replaced', () => {
  const repo = createRepo();
  const hooksDir = path.join(repo.dir, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-push');
  const target = path.join(repo.dir, 'missing-legacy-hook.sh');
  fs.symlinkSync(target, hookPath);
  assert.equal(fs.existsSync(hookPath), false);

  const install = runInstaller(repo.dir, ['--install']);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /preserved existing pre-push hook as pre-push\.pre-minepanel-legacy/u);
  assert.equal(fs.lstatSync(hookPath).isFile(), true);
  assert.match(fs.readFileSync(hookPath, 'utf8'), /minepanel-managed-hook/u);
  const canonical = path.join(hooksDir, 'pre-push.pre-minepanel-legacy');
  assert.equal(fs.lstatSync(canonical).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(canonical), target);

  const second = runInstaller(repo.dir, ['--install']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already installed/u);
  assert.equal(fs.readlinkSync(canonical), target);
  const legacyFiles = fs.readdirSync(hooksDir).filter((f) => f.startsWith('pre-push.pre-minepanel-'));
  assert.deepEqual(legacyFiles, ['pre-push.pre-minepanel-legacy']);
});
