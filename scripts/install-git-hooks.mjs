#!/usr/bin/env node

// Idempotent, worktree-aware installer for the MinePanel tracked pre-push hook.
// It writes a stable dispatcher into the repository's shared hooks directory
// (the common git directory hooks directory, used by every linked worktree)
// and never changes any git config, global or local. The dispatcher resolves
// the active worktree's tracked .githooks/pre-push at push time and fails
// closed when a branch predates that tracked hook. Existing unrelated hooks
// and one active legacy pre-push hook are preserved and chained; older
// preserved hooks are archived and never chained.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const DISPATCHER_MARKER = '# minepanel-managed-hook: pre-push v1';
const LEGACY_PREFIX = 'pre-push.pre-minepanel-';
const LEGACY_CANONICAL = `${LEGACY_PREFIX}legacy`;

const git = (cwd, args) =>
  spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });

export const dispatcherContent = () => `#!/usr/bin/env bash
${DISPATCHER_MARKER}
# Installed by scripts/install-git-hooks.mjs. Shared by every linked worktree
# of this repository; resolves the active worktree at invocation time.
set -euo pipefail

hooks_dir=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
top=$(git rev-parse --show-toplevel 2>/dev/null) || {
  printf 'pre-push: not inside a git working tree\\n' >&2
  exit 1
}
hook="$top/.githooks/pre-push"

if [ ! -f "$hook" ] || [ ! -x "$hook" ]; then
  printf 'pre-push: tracked hook %s is missing or not executable in %s\\n' '.githooks/pre-push' "$top" >&2
  printf 'pre-push: this branch predates the local pre-push contract; merge or rebase onto master. Refusing to skip validation.\\n' >&2
  exit 1
fi

legacy="$hooks_dir/${LEGACY_CANONICAL}"
if [ -f "$legacy" ] && [ -x "$legacy" ]; then
  stdin_file=$(mktemp "\${TMPDIR:-/tmp}/minepanel-pre-push-stdin.XXXXXX") || {
    printf 'pre-push: cannot create temporary stdin file\\n' >&2
    exit 1
  }
  cat >"$stdin_file"
  status=0
  "$legacy" "$@" <"$stdin_file" || status=$?
  if [ "$status" -ne 0 ]; then
    rm -f "$stdin_file"
    exit "$status"
  fi
  exec 3<"$stdin_file"
  rm -f "$stdin_file"
  exec "$hook" "$@" <&3
elif [ -e "$legacy" ] || [ -L "$legacy" ]; then
  printf 'pre-push: ignoring non-executable preserved legacy hook %s\\n' "$legacy" >&2
fi
exec "$hook" "$@"
`;

const lstatOrNull = (file) => {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
};

const legacyEntry = (file) => {
  const stat = lstatOrNull(file);
  if (stat === null) return null;
  try {
    if (stat.isSymbolicLink()) return { isSymlink: true, content: fs.readlinkSync(file) };
    if (stat.isFile()) return { isSymlink: false, content: fs.readFileSync(file, 'utf8') };
  } catch {
    return null;
  }
  return null;
};

const sameLegacyEntry = (a, b) =>
  a !== null && b !== null && a.isSymlink === b.isSymlink && a.content === b.content;

const legacyHash = (entry) => crypto.createHash('sha256').update(entry.content).digest('hex').slice(0, 8);

const archiveSlotFor = (hooksDir, entry) => {
  const base = path.join(hooksDir, `${LEGACY_PREFIX}legacy-${legacyHash(entry)}`);
  for (let index = 1; ; index += 1) {
    const candidate = index === 1 ? base : `${base}-${index}`;
    if (lstatOrNull(candidate) === null) return candidate;
    if (sameLegacyEntry(legacyEntry(candidate), entry)) return candidate;
  }
};

const preserveExistingHook = (hooksDir, hookPath) => {
  const incoming = legacyEntry(hookPath);
  if (incoming === null) {
    throw new Error(`${hookPath} exists and is not a regular file or symlink; refusing to replace it`);
  }
  const canonical = path.join(hooksDir, LEGACY_CANONICAL);
  const active = legacyEntry(canonical);
  if (active === null && lstatOrNull(canonical) !== null) {
    throw new Error(`${canonical} exists and is not a regular file or symlink; refusing to chain it`);
  }
  if (active !== null && !sameLegacyEntry(active, incoming)) {
    // Keep exactly one active legacy hook: archive the previous one under its hash.
    const archive = archiveSlotFor(hooksDir, active);
    if (!sameLegacyEntry(legacyEntry(archive), active)) fs.renameSync(canonical, archive);
  }
  if (sameLegacyEntry(legacyEntry(canonical), incoming)) {
    // The identical legacy hook is already the active preserved hook.
    fs.rmSync(hookPath, { force: true });
  } else {
    fs.renameSync(hookPath, canonical);
  }
  return path.basename(canonical);
};

const repoContext = (cwd) => {
  const topResult = git(cwd, ['rev-parse', '--show-toplevel']);
  if (topResult.status !== 0) {
    throw new Error('not inside a git working tree');
  }
  const top = topResult.stdout.trim();
  const hooksPathResult = git(top, ['config', '--show-origin', '--get', 'core.hooksPath']);
  if (hooksPathResult.status === 0 && hooksPathResult.stdout.trim() !== '') {
    const line = hooksPathResult.stdout.trim().split('\n')[0] ?? '';
    const tab = line.indexOf('\t');
    const origin = tab === -1 ? 'unknown origin' : line.slice(0, tab);
    const value = tab === -1 ? line : line.slice(tab + 1);
    throw new Error(
      `core.hooksPath is set to "${value}" (${origin}); the installer will not overwrite an existing hooks path. Remove it or install a chained dispatcher there manually, then re-run.`,
    );
  }
  const gitPath = git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (gitPath.status !== 0) throw new Error('cannot resolve the repository hooks directory');
  const rawHooks = gitPath.stdout.trim();
  const hooksDir = path.isAbsolute(rawHooks) ? rawHooks : path.resolve(top, rawHooks);
  return { top, hooksDir };
};

const listLegacy = (hooksDir) => {
  if (!fs.existsSync(hooksDir)) return [];
  return fs
    .readdirSync(hooksDir)
    .filter((name) => name.startsWith(LEGACY_PREFIX))
    .filter((name) => {
      const stat = fs.lstatSync(path.join(hooksDir, name));
      return stat.isFile() || stat.isSymbolicLink();
    })
    .sort();
};

const writeExecutableAtomic = (target, content) => {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
};

const readIfRegular = (file) => {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

export const installRepository = (cwd) => {
  const { top, hooksDir } = repoContext(cwd);
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-push');
  const content = dispatcherContent();

  let backup = null;
  const hookStat = lstatOrNull(hookPath);
  if (hookStat !== null) {
    const existing = readIfRegular(hookPath);
    // lstat-based check: a dangling symlink is still an existing hook and must
    // be preserved instead of silently overwritten.
    if (existing === null && !hookStat.isSymbolicLink()) {
      throw new Error(`${hookPath} exists and is not a regular file or symlink; refusing to replace it`);
    }
    if (existing === null || !existing.includes(DISPATCHER_MARKER)) {
      backup = preserveExistingHook(hooksDir, hookPath);
    }
  }

  const current = readIfRegular(hookPath);
  const mode = (() => {
    try {
      return fs.statSync(hookPath).mode & 0o777;
    } catch {
      return 0;
    }
  })();
  if (current === content && mode === 0o755) {
    return { top, hooksDir, changed: false, backup, legacy: listLegacy(hooksDir) };
  }
  writeExecutableAtomic(hookPath, content);

  // Tracked hook availability in the current checkout is reported but does not
  // block installing the shared dispatcher for worktrees that have the hook.
  const tracked = path.join(top, '.githooks', 'pre-push');
  const trackedHook = fs.existsSync(tracked) && fs.statSync(tracked).isFile();
  let trackedExecutable = false;
  try {
    fs.accessSync(tracked, fs.constants.X_OK);
    trackedExecutable = true;
  } catch {}
  return {
    top,
    hooksDir,
    changed: true,
    backup,
    legacy: listLegacy(hooksDir),
    tracked,
    trackedHook,
    trackedExecutable,
  };
};

export const checkRepository = (cwd) => {
  const problems = [];
  let context;
  try {
    context = repoContext(cwd);
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : 'unknown repository error'] };
  }
  const { top, hooksDir } = context;
  const hookPath = path.join(hooksDir, 'pre-push');
  const content = readIfRegular(hookPath);
  if (content === null) {
    problems.push(`dispatcher missing at ${hookPath}; run: node scripts/install-git-hooks.mjs --install`);
  } else {
    if (!content.includes(DISPATCHER_MARKER)) {
      problems.push(`${hookPath} exists but is not a managed MinePanel dispatcher`);
    } else if (content !== dispatcherContent()) {
      problems.push(`${hookPath} is out of date; run: node scripts/install-git-hooks.mjs --install`);
    }
    try {
      if ((fs.statSync(hookPath).mode & 0o111) === 0) problems.push(`${hookPath} is not executable`);
    } catch {
      problems.push(`${hookPath} cannot be inspected`);
    }
  }
  const tracked = path.join(top, '.githooks', 'pre-push');
  if (!fs.existsSync(tracked)) {
    problems.push(
      `${tracked} is missing in this checkout (branch predates the tracked hook); pushes will fail closed until merged or rebased onto master`,
    );
  } else {
    try {
      if (!fs.statSync(tracked).isFile()) problems.push(`${tracked} is not a regular file`);
      fs.accessSync(tracked, fs.constants.X_OK);
    } catch {
      problems.push(`${tracked} is not executable`);
    }
  }
  const orchestrator = path.join(top, 'scripts', 'pre-push.mjs');
  if (!fs.existsSync(orchestrator)) {
    problems.push(`${orchestrator} is missing in this checkout; tracked hook cannot run validation`);
  }
  return { ok: problems.length === 0, problems, top, hooksDir };
};

const usage = `Usage: node scripts/install-git-hooks.mjs --install | --check | --help

  --install   Install/repair the shared repository pre-push dispatcher.
              One existing legacy pre-push hook is preserved as
              ${LEGACY_CANONICAL} and chained; older preserved hooks are
              archived as ${LEGACY_PREFIX}legacy-<hash> and never chained.
              Never touches git config (local, worktree or global).
  --check     Verify the dispatcher and the current checkout's tracked hook.
`;

const runCli = (argv) => {
  if (argv.length !== 1 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(usage);
    return argv.length === 1 ? 0 : 2;
  }
  const action = argv[0];
  const cwd = process.cwd();
  try {
    if (action === '--install') {
      const result = installRepository(cwd);
      process.stdout.write(`hooks directory: ${result.hooksDir}\n`);
      if (result.changed) process.stdout.write('pre-push dispatcher installed\n');
      else process.stdout.write('pre-push dispatcher already installed\n');
      if (result.backup) process.stdout.write(`preserved existing pre-push hook as ${result.backup}\n`);
      if (result.legacy.includes(LEGACY_CANONICAL)) {
        process.stdout.write(`chained legacy hook: ${LEGACY_CANONICAL}\n`);
      }
      const archived = result.legacy.filter((name) => name !== LEGACY_CANONICAL);
      if (archived.length > 0) process.stdout.write(`archived legacy hook(s): ${archived.join(', ')}\n`);
      if (result.trackedHook === false) {
        process.stdout.write(
          `warning: ${result.tracked} is missing in this checkout; pushes from it will fail closed until merged or rebased onto master\n`,
        );
      } else if (result.trackedExecutable === false) {
        process.stdout.write(`warning: ${result.tracked} is not executable in this checkout; pushes will fail closed\n`);
      }
      return 0;
    }
    if (action === '--check') {
      const result = checkRepository(cwd);
      if (result.ok) {
        process.stdout.write(`pre-push hooks ok (${result.hooksDir})\n`);
        return 0;
      }
      process.stderr.write('pre-push hooks check failed:\n');
      for (const problem of result.problems) process.stderr.write(`- ${problem}\n`);
      return 1;
    }
    process.stderr.write(`unknown argument: ${action}\n${usage}`);
    return 2;
  } catch (error) {
    process.stderr.write(`install-git-hooks: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    return 1;
  }
};

const isMain = () => {
  if (process.argv[1] === undefined) return false;
  const self = fs.realpathSync(fileURLToPath(import.meta.url));
  const invoked = fs.realpathSync(path.resolve(process.argv[1]));
  return self === invoked;
};

if (isMain()) {
  process.exitCode = runCli(process.argv.slice(2));
}
