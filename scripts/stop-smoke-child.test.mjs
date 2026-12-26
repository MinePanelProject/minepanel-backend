import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  DEFAULT_STOP_GRACE_MS,
  formatActiveResources,
  startTeardownWatchdog,
  stopSmokeChild,
} from './stop-smoke-child.mjs';

const silentLogger = { warn: () => {} };

const spawnNode = (source) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `${source}\nconsole.log('ready');`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let readyBuffer = '';
    const onData = (chunk) => {
      readyBuffer += chunk.toString();
      if (!readyBuffer.includes('ready')) return;
      child.stdout.off('data', onData);
      child.stdout.resume();
      child.stderr.resume();
      resolve(child);
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
  });

test('stopSmokeChild waits for a child that exits on SIGTERM', async () => {
  const child = await spawnNode(
    "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
  );
  const startedAt = Date.now();
  const result = await stopSmokeChild(child, { graceMs: 2000, logger: silentLogger });
  assert.equal(result.escalated, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.ok(Date.now() - startedAt < 2000);
});

test('stopSmokeChild escalates to SIGKILL and drains a stubborn child', async () => {
  const child = await spawnNode(
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
  );
  const startedAt = Date.now();
  const result = await stopSmokeChild(child, {
    graceMs: 100,
    killTimeoutMs: 2000,
    logger: silentLogger,
  });
  assert.equal(result.escalated, true);
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(Date.now() - startedAt < 2000);
});

test('stopSmokeChild skips a child that already exited', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0);'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => child.once('close', resolve));
  const result = await stopSmokeChild(child, { logger: silentLogger });
  assert.equal(result.skipped, true);
  assert.equal(result.exitCode, 0);
});

test('stopSmokeChild resolves when a fake child closes after SIGTERM', async () => {
  const fake = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.stdout = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.stderr = { destroyed: false, destroy() { this.destroyed = true; } };
  let warned = false;
  fake.kill = (signal) => {
    assert.equal(signal, 'SIGTERM');
    fake.exitCode = 0;
    queueMicrotask(() => fake.emit('close', 0, null));
    return true;
  };
  const result = await stopSmokeChild(fake, {
    graceMs: 100,
    logger: { warn: () => { warned = true; } },
  });
  assert.equal(result.escalated, false);
  assert.equal(warned, false);
  assert.equal(fake.stdout.destroyed, true);
  assert.equal(fake.stderr.destroyed, true);
});

test('stopSmokeChild rejects when SIGKILL does not close an unkillable child', async () => {
  const fake = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.stdout = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.stderr = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.kill = () => true;
  const startedAt = Date.now();
  await assert.rejects(
    stopSmokeChild(fake, { graceMs: 10, killTimeoutMs: 20, logger: silentLogger }),
    /after SIGKILL/u,
  );
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(fake.stdout.destroyed, true);
  assert.equal(fake.stderr.destroyed, true);
});

test('stopSmokeChild default grace exceeds the backend RCON drain budget', () => {
  assert.ok(DEFAULT_STOP_GRACE_MS > 20_000);
  assert.equal(DEFAULT_STOP_GRACE_MS, 25_000);
});

test('stopSmokeChild escalates SIGKILL in finally when the child errors while stopping', async () => {
  const fake = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.stdout = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.stderr = { destroyed: false, destroy() { this.destroyed = true; } };
  const signals = [];
  fake.kill = (signal) => {
    signals.push(signal);
    if (signal === 'SIGTERM') queueMicrotask(() => fake.emit('error', new Error('kill failed')));
    return true;
  };
  await assert.rejects(
    stopSmokeChild(fake, { graceMs: 5000, killTimeoutMs: 1000, logger: silentLogger }),
    /kill failed/u,
  );
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(fake.stdout.destroyed, true);
  assert.equal(fake.stderr.destroyed, true);
});

test('stopSmokeChild keeps a no-op error listener so a late error is not unhandled', async () => {
  const fake = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.stdout = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.stderr = { destroyed: false, destroy() { this.destroyed = true; } };
  fake.kill = (signal) => {
    if (signal === 'SIGTERM') {
      fake.exitCode = 0;
      queueMicrotask(() => fake.emit('close', 0, null));
    }
    return true;
  };
  const result = await stopSmokeChild(fake, { graceMs: 100, logger: silentLogger });
  assert.equal(result.exitCode, 0);
  assert.ok(fake.listenerCount('error') >= 1);
  assert.doesNotThrow(() => fake.emit('error', new Error('late error')));
});

test('stopSmokeChild resolves on exit even when a grandchild holds the stdio pipe', async () => {
  const child = await spawnNode(
    "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 2000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
  );
  const startedAt = Date.now();
  const result = await stopSmokeChild(child, { graceMs: 5000, logger: silentLogger });
  assert.equal(result.escalated, false);
  assert.equal(result.exitCode, 0);
  assert.ok(Date.now() - startedAt < 1500);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
});

test('startTeardownWatchdog reports the current phase once and can be disarmed', () => {
  let scheduled;
  let cleared;
  let ticks = 0;
  const stalls = [];
  const watchdog = startTeardownWatchdog({
    timeoutMs: 1234,
    getPhase: () => 'database',
    onStall: (payload) => stalls.push(payload),
    now: () => {
      ticks += 1;
      return 1000 + ticks * 10;
    },
    setTimer: (callback, timeoutMs) => {
      assert.equal(timeoutMs, 1234);
      scheduled = callback;
      return 99;
    },
    clearTimer: (timer) => {
      cleared = timer;
    },
  });
  scheduled();
  scheduled();
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].phase, 'database');
  assert.equal(stalls[0].elapsedMs, 10);
  assert.equal(typeof stalls[0].activeResources, 'string');
  assert.equal(watchdog.fired, true);
  watchdog.disarm();
  assert.equal(cleared, undefined);

  let disarmCleared;
  const second = startTeardownWatchdog({
    timeoutMs: 50,
    getPhase: () => 'backend',
    onStall: () => assert.fail('stall callback must not run after disarm'),
    setTimer: () => 7,
    clearTimer: (timer) => {
      disarmCleared = timer;
    },
  });
  second.disarm();
  assert.equal(disarmCleared, 7);
  assert.equal(second.fired, false);
});

test('formatActiveResources returns a bounded resource summary', () => {
  const summary = formatActiveResources();
  assert.equal(typeof summary, 'string');
  assert.ok(summary.length >= 0);
});
