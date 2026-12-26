/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(process.cwd(), 'scripts', 'check-deployment-contract.mjs');
const CONTRACT_FILES = [
  '.github/workflows/ci.yml',
  'docker-compose.yml',
  'docker-compose.backups.yml',
  'Dockerfile',
  'README.md',
  'docs/deployment.md',
  'docs/minecraft-account-linking.md',
  'Caddyfile',
  'Caddyfile.logging',
];

interface RunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runContract = (root: string): RunResult => {
  try {
    const stdout = execFileSync('bun', [SCRIPT, root], { encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
};

const copyContractTree = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deployment-contract-'));
  for (const relativePath of CONTRACT_FILES) {
    const target = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), relativePath), target);
  }
  return dir;
};

describe('deployment contract proxy log-redaction checks', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes on the repository tree and on an exact copy', () => {
    const repoRun = runContract(process.cwd());
    expect(repoRun.status).toBe(0);
    expect(repoRun.stdout).toContain('deployment/release contract ok');

    const dir = copyContractTree();
    tempDirs.push(dir);
    const copyRun = runContract(dir);
    expect(copyRun.status).toBe(0);
    expect(copyRun.stdout).toContain('deployment/release contract ok');
  });

  it('rejects an unsafe access-log block in the stock Caddyfile', () => {
    const dir = copyContractTree();
    tempDirs.push(dir);
    const caddyPath = path.join(dir, 'Caddyfile');
    const original = fs.readFileSync(caddyPath, 'utf8');
    fs.writeFileSync(
      caddyPath,
      original.replace(
        'reverse_proxy nestjs:3000',
        'log {\n\t\toutput file /logs/access.log\n\t}\n\treverse_proxy nestjs:3000',
      ),
    );
    const result = runContract(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('stock Caddyfile access log');
  });

  it('rejects a hardened Caddyfile.logging variant that drops a required redaction', () => {
    const dir = copyContractTree();
    tempDirs.push(dir);
    const variantPath = path.join(dir, 'Caddyfile.logging');
    const original = fs.readFileSync(variantPath, 'utf8');
    fs.writeFileSync(variantPath, original.replace('resp_headers>Location delete', ''));
    const result = runContract(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('hardened Caddyfile Location delete');
  });

  it('rejects deployment docs that drop the canonical rule or example', () => {
    const dir = copyContractTree();
    tempDirs.push(dir);
    const docsPath = path.join(dir, 'docs', 'deployment.md');
    const original = fs.readFileSync(docsPath, 'utf8');
    fs.writeFileSync(docsPath, original.replaceAll('request>headers delete', ''));
    const result = runContract(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('deployment docs example header delete');
  });

  it('rejects account-linking docs that drop the redaction rule', () => {
    const dir = copyContractTree();
    tempDirs.push(dir);
    const docsPath = path.join(dir, 'docs', 'minecraft-account-linking.md');
    const original = fs.readFileSync(docsPath, 'utf8');
    fs.writeFileSync(docsPath, original.replaceAll('Caddyfile.logging', 'Caddyfile'));
    const result = runContract(dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('linking docs hardened variant');
  });
});
