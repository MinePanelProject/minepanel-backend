import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'scripts', 'shutdown-bun-fixture.mjs');
const GRACE_MS = 5_000;

const runScenario = async (mode) => {
  const child = spawn('bun', [fixture, mode], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  let exitInfo;
  const exited = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      reject(new Error(`fixture ${mode} did not become ready: ${stderr || stdout}`));
    }, GRACE_MS);
    const poll = () => {
      if (stdout.includes(`READY ${mode}`)) {
        clearTimeout(deadline);
        resolve();
        return;
      }
      if (exitInfo !== undefined) {
        clearTimeout(deadline);
        reject(new Error(`fixture ${mode} exited before ready: ${stderr || stdout}`));
        return;
      }
      setTimeout(poll, 20);
    };
    poll();
  });

  const startedAt = Date.now();
  child.kill('SIGTERM');
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => {
      setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`fixture ${mode} did not exit within ${GRACE_MS}ms: ${stderr || stdout}`));
      }, GRACE_MS);
    }),
  ]);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.signal, null, `fixture ${mode} required a signal: ${stderr}`);
  assert.equal(result.code, 0, `fixture ${mode} exited ${result.code}: ${stderr || stdout}`);
  assert.match(stdout, /SHUTDOWN_OUTCOME \{"drained":true,"exitCode":0\}/u);
  assert.ok(elapsedMs < GRACE_MS, `fixture ${mode} took ${elapsedMs}ms`);
  return elapsedMs;
};

for (const mode of ['zero', 'keepalive', 'websocket', 'both']) {
  test(`SIGTERM exits cleanly under Bun before the stop grace (${mode})`, async () => {
    await runScenario(mode);
  });
}
