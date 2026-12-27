import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const workflowText = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
const workflow = yaml.load(workflowText);
const on = workflow.on ?? workflow[true];
const classifyScript = workflow.jobs.changes.steps.find((step) => step.id === 'classify').run;

const runClassifier = (repo, env) => {
  const outputFile = path.join(repo, '.github_output');
  fs.writeFileSync(outputFile, '');
  const result = spawnSync('bash', ['-e', '-c', classifyScript], {
    cwd: repo,
    env: { ...process.env, GITHUB_OUTPUT: outputFile, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = {};
  for (const line of fs.readFileSync(outputFile, 'utf8').split('\n')) {
    if (!line) continue;
    const [key, value] = line.split('=');
    outputs[key] = value;
  }
  return outputs;
};

const createRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-classifier-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: gitEnv }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (files, message) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    git('add', '-A');
    git('commit', '--allow-empty', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const base = commit({ 'README.md': 'base\n' }, 'base');
  return { dir, commit, base };
};

test('workflow concurrency cancels pull requests only', () => {
  assert.equal(workflow.concurrency.group, '${{ github.workflow }}-${{ github.ref }}');
  assert.equal(
    workflow.concurrency['cancel-in-progress'],
    "${{ github.event_name == 'pull_request' }}",
  );
  assert.doesNotMatch(workflowText, /cancel-in-progress:\s*true/u);
});

test('master and tag validation/publish are never cancelled by a newer push', () => {
  // Workflow-level concurrency keeps the cancel expression event-scoped. No
  // job-level concurrency may override it, and release validation/publish stay
  // push-only with every release gate preserved.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.concurrency, undefined, `${name} must not override workflow concurrency`);
  }
  for (const jobName of ['trusted-lifecycle', 'publish']) {
    const condition = workflow.jobs[jobName].if;
    assert.match(condition, /github\.event_name == 'push'/u);
    assert.match(condition, /github\.ref == 'refs\/heads\/master' \|\| startsWith\(github\.ref, 'refs\/tags\/v'\)/u);
  }
  assert.deepEqual(workflow.jobs.publish.needs, [
    'changes',
    'test',
    'rust',
    'migration',
    'e2e',
    'image',
    'dockerfile-build',
    'trusted-lifecycle',
  ]);
  assert.deepEqual(workflow.jobs['trusted-lifecycle'].needs, ['changes', 'test', 'migration']);
});

test('docs-only events are classified and run the docs-contract job', () => {
  for (const event of ['pull_request', 'push']) {
    const config = on[event];
    if (config !== null && config !== undefined) {
      assert.equal(Object.hasOwn(config, 'paths-ignore'), false, `${event} still filters paths`);
    }
  }
  const docsContract = workflow.jobs['docs-contract'];
  assert.deepEqual(docsContract.needs, ['changes']);
  assert.match(docsContract.if, /needs\.changes\.outputs\.docs == 'true'/u);
  const steps = (docsContract.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(steps, /bun run check:scripts/u);
  assert.match(steps, /bun run check:deployment/u);
  const docsGatedJobs = Object.entries(workflow.jobs)
    .filter(([, job]) => typeof job.if === 'string' && job.if.includes('outputs.docs'))
    .map(([name]) => name);
  assert.deepEqual(docsGatedJobs, ['docs-contract']);
});

test('PR image smokes stay on bridge without a Docker socket; publish keeps host', () => {
  for (const jobName of ['image', 'dockerfile-build']) {
    const steps = (workflow.jobs[jobName].steps ?? []).map((step) => step.run ?? '').join('\n');
    assert.doesNotMatch(steps, /--network host/u, `${jobName} uses host networking`);
    assert.match(steps, /--add-host=host\.docker\.internal:host-gateway/u);
    assert.doesNotMatch(steps, /-v \/var\/run\/docker\.sock/u);
  }
  const publishSteps = (workflow.jobs.publish.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(publishSteps, /--network host/u);
});

test('release publish splits trusted smoke, native per-platform digest builds and manifest merge', () => {
  assert.deepEqual(workflow.jobs.publish.needs, [
    'changes',
    'test',
    'rust',
    'migration',
    'e2e',
    'image',
    'dockerfile-build',
    'trusted-lifecycle',
  ]);
  assert.deepEqual(workflow.jobs.publish.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs['publish-images'].needs, ['changes', 'publish']);
  assert.deepEqual(workflow.jobs['publish-manifest'].needs, ['changes', 'publish-images']);
  for (const jobName of ['publish-images', 'publish-manifest']) {
    const condition = workflow.jobs[jobName].if;
    assert.match(condition, /github\.event_name == 'push'/u);
    assert.match(condition, /github\.ref == 'refs\/heads\/master' \|\| startsWith\(github\.ref, 'refs\/tags\/v'\)/u);
    assert.deepEqual(workflow.jobs[jobName].permissions, { contents: 'read', packages: 'write' });
  }

  const build = workflow.jobs['publish-images'];
  assert.equal(build['runs-on'], '${{ matrix.runner }}');
  assert.deepEqual(build.strategy.matrix.include, [
    { platform: 'amd64', runner: 'ubuntu-latest' },
    { platform: 'arm64', runner: 'ubuntu-24.04-arm' },
  ]);
  const imageBuilds = build.steps.filter(
    (step) => step.uses === 'docker/build-push-action@53b7df96c91f9c12dcc8a07bcb9ccacbed38856a',
  );
  assert.equal(imageBuilds.length, 2, 'backend and fs-helper digest builds');
  for (const step of imageBuilds) {
    assert.equal(step.with.platforms, 'linux/${{ matrix.platform }}');
    assert.match(
      step.with.outputs,
      /^type=image,name=\$\{\{ steps\.repo\.outputs\.(?:helper_)?image \}\},push-by-digest=true,name-canonical=true,push=true$/u,
    );
    assert.equal(step.with.provenance, 'mode=max');
    assert.equal(step.with.sbom, true);
    assert.match(step.with['cache-from'], /^type=gha,scope=(?:backend|fs-helper)-\$\{\{ matrix\.platform \}\}$/u);
    assert.match(step.with['cache-to'], /^type=gha,scope=(?:backend|fs-helper)-\$\{\{ matrix\.platform \}\},mode=max$/u);
    assert.equal(step.with.tags, undefined, 'tags are applied by the manifest merge only');
    assert.equal(step.with.push, undefined);
  }
  const upload = build.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'digests-${{ matrix.platform }}');
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with['retention-days'], 1);

  const manifest = workflow.jobs['publish-manifest'];
  const download = manifest.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.pattern, 'digests-*');
  assert.equal(download.with['merge-multiple'], true);
  const manifestRun = manifest.steps.map((step) => step.run ?? '').join('\n');
  assert.equal(manifestRun.match(/docker buildx imagetools create/gu)?.length, 1, 'single merge helper');
  assert.match(manifestRun, /create_manifest "\$BACKEND_IMAGE"/u);
  assert.match(manifestRun, /create_manifest "\$HELPER_IMAGE"/u);
  assert.match(manifestRun, /for platform in linux\/amd64 linux\/arm64/u);
  assert.match(manifestRun, /attestation-manifest/u);
  assert.match(manifestRun, /filesystem helper digest:/u);
  assert.match(manifestRun, /imagetools inspect --raw/u, 'source digest attestation check');

  const publishRun = workflow.jobs.publish.steps.map((step) => step.run ?? '').join('\n');
  assert.match(publishRun, /--network host/u);
  assert.doesNotMatch(publishRun, /imagetools create/u);
  assert.doesNotMatch(workflowText, /setup-qemu-action/u, 'no emulated release build');
  assert.doesNotMatch(workflowText, /platforms: linux\/amd64,linux\/arm64/u, 'no single-run multi-arch build');
});

test('image cache scopes are per platform and each has a single writer', () => {
  const writers = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const cacheTo = step.with?.['cache-to'];
      if (!cacheTo) continue;
      const scope = /^type=gha,scope=([^,]+),mode=max$/u.exec(cacheTo)?.[1];
      assert.ok(scope, `${name}: malformed cache-to ${cacheTo}`);
      writers.push({ job: name, scope });
    }
  }
  const scopes = writers.map((entry) => entry.scope);
  assert.equal(new Set(scopes).size, scopes.length, `duplicate cache writer scope: ${scopes.join(', ')}`);
  assert.deepEqual(
    writers.filter((entry) => entry.job === 'image').map((entry) => entry.scope).sort(),
    ['backend-amd64', 'fs-helper-amd64'],
  );
  assert.deepEqual(
    writers.filter((entry) => entry.job === 'publish-images').map((entry) => entry.scope).sort(),
    ['backend-${{ matrix.platform }}', 'fs-helper-${{ matrix.platform }}'],
  );
  for (const jobName of ['dockerfile-build', 'publish']) {
    const steps = workflow.jobs[jobName].steps ?? [];
    assert.deepEqual(
      steps.map((step) => step.with?.['cache-to']).filter(Boolean),
      [],
      `${jobName} must not write cache`,
    );
    assert.deepEqual(
      steps.map((step) => step.with?.['cache-from']).filter(Boolean),
      ['type=gha,scope=backend-amd64'],
      `${jobName} reads the amd64 backend scope`,
    );
  }
  for (const jobName of ['image', 'dockerfile-build', 'publish', 'docs-contract']) {
    assert.equal(workflow.jobs[jobName].permissions?.['packages'], undefined, `${jobName} registry write`);
  }
});

test('classifier emits docs and code classes for PR and push diffs', () => {
  const repo = createRepo();
  try {
    const docsOnly = repo.commit({ 'README.md': 'docs change\n' }, 'docs');
    const backendOnly = repo.commit({ 'src/main.ts': 'export {};\n' }, 'backend');
    const docsAndBackend = repo.commit(
      { 'docs/deployment.md': 'docs\n', 'package.json': '{}\n' },
      'docs+backend',
    );
    const rustOnly = repo.commit({ 'fs-helper/src/lib.rs': '// rust\n' }, 'rust');
    const githooksOnly = repo.commit({ '.githooks/pre-push': '#!/usr/bin/env bash\n' }, 'githooks');
    const unknown = repo.commit({ 'mystery.bin': 'x\n' }, 'unknown');
    const empty = repo.commit({}, 'empty');

    const pr = (base, head) =>
      runClassifier(repo.dir, {
        EVENT_NAME: 'pull_request',
        PR_BASE: base,
        PR_HEAD: head,
        PUSH_BEFORE: '',
        PUSH_AFTER: '',
        WORKFLOW_REF: 'refs/pull/1/merge',
      });

    assert.deepEqual(pr(repo.base, docsOnly), {
      backend: 'false',
      rust: 'false',
      ci: 'false',
      all: 'false',
      docs: 'true',
    });
    assert.deepEqual(pr(docsOnly, backendOnly), {
      backend: 'true',
      rust: 'false',
      ci: 'false',
      all: 'false',
      docs: 'false',
    });
    assert.deepEqual(pr(backendOnly, docsAndBackend), {
      backend: 'true',
      rust: 'false',
      ci: 'false',
      all: 'false',
      docs: 'true',
    });
    assert.deepEqual(pr(docsAndBackend, rustOnly), {
      backend: 'false',
      rust: 'true',
      ci: 'false',
      all: 'false',
      docs: 'false',
    });
    assert.deepEqual(pr(rustOnly, githooksOnly), {
      backend: 'false',
      rust: 'false',
      ci: 'true',
      all: 'false',
      docs: 'false',
    });
    assert.deepEqual(pr(githooksOnly, unknown), {
      backend: 'false',
      rust: 'false',
      ci: 'false',
      all: 'true',
      docs: 'false',
    });
    assert.deepEqual(pr(unknown, empty), {
      backend: 'false',
      rust: 'false',
      ci: 'false',
      all: 'false',
      docs: 'false',
    });
    assert.equal(
      pr('0000000000000000000000000000000000000000', empty).all,
      'true',
      'missing base falls back to all=true',
    );

    const push = (before, after, ref = 'refs/heads/master') =>
      runClassifier(repo.dir, {
        EVENT_NAME: 'push',
        PR_BASE: '',
        PR_HEAD: '',
        PUSH_BEFORE: before,
        PUSH_AFTER: after,
        WORKFLOW_REF: ref,
      });

    assert.deepEqual(push(repo.base, docsOnly), {
      backend: 'false',
      rust: 'false',
      ci: 'false',
      all: 'false',
      docs: 'true',
    });
    assert.deepEqual(push(rustOnly, unknown), {
      backend: 'false',
      rust: 'false',
      ci: 'true',
      all: 'true',
      docs: 'false',
    });
    assert.equal(
      push(rustOnly, rustOnly, 'refs/tags/v1.0.0').all,
      'true',
      'tag ref forces all=true',
    );
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});
