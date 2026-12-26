/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../../test/support/player-read-enrollment-fixture';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/check-sealed-enrollment-build.mjs');
const SOURCE_REL = 'src/player-management/evidence/sealed-enrollment.generated.ts';
const DIST_REL = 'dist/src/player-management/evidence/sealed-enrollment.generated.js';
const REGISTRY_REL = 'src/player-management/evidence/sealed-enrollment.ts';

const tempRoots: string[] = [];

const git = (root: string, args: string[]): void => {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
};

const runGate = (
  root: string,
  args: string[] = ['--root', root, '--require-dist'],
): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync('bun', [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1' },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
};

const makeFixture = (options?: { commitSourceOverride?: string; withGit?: boolean }): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sealed-gate-fixture-'));
  tempRoots.push(root);
  mkdirSync(path.join(root, 'src/player-management/evidence'), { recursive: true });
  mkdirSync(path.join(root, 'src/docker'), { recursive: true });
  mkdirSync(path.join(root, 'dist/src/player-management/evidence'), { recursive: true });
  copyFileSync(
    path.join(REPO_ROOT, 'src/player-management/evidence/sealed-enrollment.ts'),
    path.join(root, REGISTRY_REL),
  );
  copyFileSync(
    path.join(REPO_ROOT, 'src/player-management/player-read-profile.ts'),
    path.join(root, 'src/player-management/player-read-profile.ts'),
  );
  copyFileSync(
    path.join(REPO_ROOT, 'src/docker/runtime-target-identity.ts'),
    path.join(root, 'src/docker/runtime-target-identity.ts'),
  );
  copyFileSync(path.join(REPO_ROOT, 'tsconfig.json'), path.join(root, 'tsconfig.json'));
  const sourceContent = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
  writeFileSync(path.join(root, SOURCE_REL), options?.commitSourceOverride ?? sourceContent);
  const distPath = path.join(REPO_ROOT, DIST_REL);
  if (!existsSync(distPath)) {
    throw new Error('run bun run build before the sealed-enrollment gate tests');
  }
  copyFileSync(distPath, path.join(root, DIST_REL));
  if (options?.withGit === false) {
    return root;
  }
  writeFileSync(path.join(root, '.gitignore'), 'dist/\nnode_modules/\n');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'gate-test@example.invalid']);
  git(root, ['config', 'user.name', 'Gate Test']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'fixture']);
  if (options?.commitSourceOverride !== undefined) {
    writeFileSync(path.join(root, SOURCE_REL), sourceContent);
  }
  return root;
};

afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('sealed-enrollment Docker build-context gate', () => {
  const dockerArgs = (root: string): string[] => [
    '--root',
    root,
    '--require-dist',
    '--docker-build-context',
  ];

  it('passes in an explicit git-free build context and keeps strict mode default', () => {
    const root = makeFixture({ withGit: false });
    const result = runGate(root, dockerArgs(root));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('docker build context sealed-enrollment gate satisfied');

    const strictResult = runGate(root);
    expect(strictResult.status).not.toBe(0);
    expect(strictResult.stderr).toContain('requires a git working tree');
  });

  it('refuses the Docker context mode inside a git working tree or with .git metadata', () => {
    const root = makeFixture();
    const result = runGate(root, dockerArgs(root));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('build context without .git metadata');

    const nested = mkdtempSync(path.join(os.tmpdir(), 'sealed-gate-nested-'));
    tempRoots.push(nested);
    const subdir = path.join(root, 'context-without-dot-git');
    mkdirSync(subdir);
    cpSync(path.join(root, 'src'), path.join(subdir, 'src'), { recursive: true });
    cpSync(path.join(root, 'dist'), path.join(subdir, 'dist'), { recursive: true });
    copyFileSync(path.join(root, 'tsconfig.json'), path.join(subdir, 'tsconfig.json'));
    const nestedResult = runGate(subdir, dockerArgs(subdir));
    expect(nestedResult.status).not.toBe(0);
    expect(nestedResult.stderr).toContain('build context without a git working tree');
  });

  it('fails closed on stray sealed-enrollment files in the copied context', () => {
    const root = makeFixture({ withGit: false });
    writeFileSync(
      path.join(root, 'src/player-management/evidence/sealed-enrollment.canary.ts'),
      'export const leaked = true;\n',
    );
    writeFileSync(path.join(root, 'sealed-enrollment.v1.json'), '{}\n');
    const result = runGate(root, dockerArgs(root));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('stray sealed-enrollment file(s) in Docker build context');
    expect(result.stderr).toContain('src/player-management/evidence/sealed-enrollment.canary.ts');
    expect(result.stderr).toContain('sealed-enrollment.v1.json');
  });

  it('still enforces exact source and dist hashes in Docker context mode', () => {
    const altered = makeFixture({ withGit: false });
    writeFileSync(
      path.join(altered, SOURCE_REL),
      `${readFileSync(path.join(altered, SOURCE_REL), 'utf8')}\n// altered stub\n`,
    );
    const alteredResult = runGate(altered, dockerArgs(altered));
    expect(alteredResult.status).not.toBe(0);
    expect(alteredResult.stderr).toContain('source module sha256');

    const stale = makeFixture({ withGit: false });
    writeFileSync(
      path.join(stale, DIST_REL),
      `${readFileSync(path.join(stale, DIST_REL), 'utf8')}\n// stale dist\n`,
    );
    const staleResult = runGate(stale, dockerArgs(stale));
    expect(staleResult.status).not.toBe(0);
    expect(staleResult.stderr).toContain('dist module sha256');
  });
});

describe('sealed-enrollment build gate (exact hashes and loaded values)', () => {
  it('passes on the canonical normal source, dist and empty registry', () => {
    const root = makeFixture();
    const result = runGate(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('normal sealed-enrollment build gate satisfied');
  });

  it('fails on an altered stub, nonempty export and extra export', () => {
    const altered = makeFixture();
    writeFileSync(
      path.join(altered, SOURCE_REL),
      `${readFileSync(path.join(altered, SOURCE_REL), 'utf8')}\n// altered stub\n`,
    );
    const alteredResult = runGate(altered);
    expect(alteredResult.status).not.toBe(0);
    expect(alteredResult.stderr).toContain('source module sha256');

    const nonempty = makeFixture();
    const source = readFileSync(path.join(nonempty, SOURCE_REL), 'utf8');
    writeFileSync(
      path.join(nonempty, SOURCE_REL),
      source.replace('Object.freeze([])', "Object.freeze([{ enrollmentId: 'leaked-canary' }])"),
    );
    const nonemptyResult = runGate(nonempty);
    expect(nonemptyResult.status).not.toBe(0);
    expect(nonemptyResult.stderr).toContain('inputs export is not empty');

    const extraExport = makeFixture();
    writeFileSync(
      path.join(extraExport, SOURCE_REL),
      `${readFileSync(path.join(extraExport, SOURCE_REL), 'utf8')}\nexport const EXTRA = 1;\n`,
    );
    const extraResult = runGate(extraExport);
    expect(extraResult.status).not.toBe(0);
    expect(extraResult.stderr).toContain('unexpected keys');
  });

  it('fails on stale or nonempty dist artifacts', () => {
    const stale = makeFixture();
    writeFileSync(
      path.join(stale, DIST_REL),
      `${readFileSync(path.join(stale, DIST_REL), 'utf8')}\n// stale dist\n`,
    );
    const staleResult = runGate(stale);
    expect(staleResult.status).not.toBe(0);
    expect(staleResult.stderr).toContain('dist module sha256');

    const nonempty = makeFixture();
    const dist = readFileSync(path.join(nonempty, DIST_REL), 'utf8');
    writeFileSync(
      path.join(nonempty, DIST_REL),
      dist.replace('Object.freeze([])', "Object.freeze([{ enrollmentId: 'leak' }])"),
    );
    const nonemptyResult = runGate(nonempty);
    expect(nonemptyResult.status).not.toBe(0);
    expect(nonemptyResult.stderr).toContain('dist module inputs export is not empty');

    const missing = makeFixture();
    rmSync(path.join(missing, DIST_REL));
    const missingResult = runGate(missing);
    expect(missingResult.status).not.toBe(0);
    expect(missingResult.stderr).toContain('missing compiled dist');
  });

  it('fails on untracked or modified working-tree generated source', () => {
    const untrackedCanary = makeFixture();
    writeFileSync(
      path.join(untrackedCanary, 'src/player-management/evidence/sealed-enrollment.canary.ts'),
      'export const leaked = true;\n',
    );
    const untrackedResult = runGate(untrackedCanary);
    expect(untrackedResult.status).not.toBe(0);
    expect(untrackedResult.stderr).toContain('untracked sealed-enrollment canary');

    const untrackedSource = makeFixture();
    git(untrackedSource, ['rm', '-q', '--cached', SOURCE_REL]);
    const notTrackedResult = runGate(untrackedSource);
    expect(notTrackedResult.status).not.toBe(0);
    expect(notTrackedResult.stderr).toContain('not tracked by git');

    const modified = makeFixture({
      commitSourceOverride: `${readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8')}\n// old\n`,
    });
    const modifiedResult = runGate(modified);
    expect(modifiedResult.status).not.toBe(0);
    expect(modifiedResult.stderr).toContain('modified, staged or untracked');
  });

  it('fails when the production registry exports any factory or loads a nonempty enrollment', () => {
    for (const factoryName of [
      'createSealedEnrollmentRegistry',
      'createSealedEnrollmentRegistryForTests',
      'buildRegistry',
      'mintSealedEnrollment',
      'makeEnrollmentRegistry',
      'registryFactory',
      'loadEnrollmentRegistryForTests',
    ]) {
      const factory = makeFixture();
      writeFileSync(
        path.join(factory, REGISTRY_REL),
        `${readFileSync(path.join(factory, REGISTRY_REL), 'utf8')}\nexport const ${factoryName} = () => null;\n`,
      );
      const factoryResult = runGate(factory);
      expect(`${factoryName}:${String(factoryResult.status === 0)}`).toBe(`${factoryName}:false`);
      expect(factoryResult.stderr).toContain('exports a registry factory');
      expect(factoryResult.stderr).toContain(factoryName);
    }

    const extraExport = makeFixture();
    writeFileSync(
      path.join(extraExport, REGISTRY_REL),
      `${readFileSync(path.join(extraExport, REGISTRY_REL), 'utf8')}\nexport const extraExport = 1;\n`,
    );
    const extraExportResult = runGate(extraExport);
    expect(extraExportResult.status).not.toBe(0);
    expect(extraExportResult.stderr).toContain('exports unexpected symbols');

    const missingExport = makeFixture();
    writeFileSync(
      path.join(missingExport, REGISTRY_REL),
      readFileSync(path.join(missingExport, REGISTRY_REL), 'utf8').replace(
        'export const sameSealedEnrollmentCapture =',
        'const sameSealedEnrollmentCapture =',
      ),
    );
    const missingExportResult = runGate(missingExport);
    expect(missingExportResult.status).not.toBe(0);
    expect(missingExportResult.stderr).toContain('missing expected exports');

    const nonemptyRegistry = makeFixture();
    const input = makeSealedEnrollmentInput({
      serverId: '11111111-1111-4111-8111-111111111111',
      containerId: 'a'.repeat(64),
      startedAt: '2026-01-01T00:00:00.000000000Z',
      imageId: `sha256:${'a'.repeat(64)}`,
    });
    makeSealedRegistryFor(input);
    const registryPath = path.join(nonemptyRegistry, REGISTRY_REL);
    const registrySource = readFileSync(registryPath, 'utf8');
    writeFileSync(
      registryPath,
      registrySource.replace(
        'buildSealedEnrollmentRegistry(SEALED_ENROLLMENT_INPUTS)',
        `buildSealedEnrollmentRegistry([${JSON.stringify(input)}])`,
      ),
    );
    const nonemptyResult = runGate(nonemptyRegistry);
    expect(nonemptyResult.status).not.toBe(0);
    expect(nonemptyResult.stderr).toContain('application sealed-enrollment registry is not empty');
  });
});
