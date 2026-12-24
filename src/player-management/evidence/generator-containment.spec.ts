/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/generate-sealed-enrollment.mjs');

const cleanupPaths: string[] = [];

afterAll(() => {
  for (const target of cleanupPaths.splice(0)) {
    rmSync(target, { recursive: true, force: true });
  }
});

const withoutCi = (overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
};

const runGenerator = (
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): { status: number | null; stderr: string; stdout: string } => {
  const result = spawnSync('bun', [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: withoutCi(envOverrides),
  });
  return {
    status: result.status,
    stderr: result.stderr ?? '',
    stdout: result.stdout ?? '',
  };
};

describe('sealed-enrollment private generator CI guard and input containment', () => {
  it('refuses CI values true and 1 (case-insensitive) before parsing input', () => {
    for (const ci of ['true', 'TRUE', '1', ' true ']) {
      const result = runGenerator(['--input', path.join(REPO_ROOT, 'does-not-exist.json')], {
        CI: ci,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('refusing to run the private canary overlay in CI');
    }
    const nonCi = runGenerator(['--input', path.join(REPO_ROOT, 'does-not-exist.json')], {
      CI: '0',
    });
    expect(nonCi.status).not.toBe(0);
    expect(nonCi.stderr).toContain('input file not found');
  });

  it('rejects in-repo dot-dot-prefixed directories and lexical in-repo symlinks', () => {
    const dotDotDir = mkdtempSync(path.join(REPO_ROOT, '..review-fixture-'));
    cleanupPaths.push(dotDotDir);
    const dotDotInput = path.join(dotDotDir, 'input.json');
    writeFileSync(dotDotInput, '{}', 'utf8');
    const dotDotResult = runGenerator(['--input', dotDotInput]);
    expect(dotDotResult.status).not.toBe(0);
    expect(dotDotResult.stderr).toContain('outside the repository/context');
    expect(dotDotResult.stderr).not.toContain('invalid');

    const externalDir = mkdtempSync(path.join(os.tmpdir(), 'sealed-input-ext-'));
    cleanupPaths.push(externalDir);
    const externalFile = path.join(externalDir, 'input.json');
    writeFileSync(externalFile, '{}', 'utf8');
    const symlinkPath = path.join(REPO_ROOT, `..review-link-${process.pid}-${Date.now()}.json`);
    symlinkSync(externalFile, symlinkPath);
    cleanupPaths.push(symlinkPath);
    const symlinkResult = runGenerator(['--input', symlinkPath]);
    expect(symlinkResult.status).not.toBe(0);
    expect(symlinkResult.stderr).toContain('outside the repository/context');
  });

  it('rejects an external symlink whose realpath resolves inside the repository', () => {
    const externalDir = mkdtempSync(path.join(os.tmpdir(), 'sealed-input-link-'));
    cleanupPaths.push(externalDir);
    const symlinkPath = path.join(externalDir, 'input.json');
    symlinkSync(path.join(REPO_ROOT, 'README.md'), symlinkPath);
    const result = runGenerator(['--input', symlinkPath]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('outside the repository/context');
  });
});
