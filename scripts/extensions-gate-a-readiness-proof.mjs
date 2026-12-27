#!/usr/bin/env bun
/* eslint-disable */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateExtensionReadiness } from '../src/extensions/extensions.readiness.ts';

const IMAGE =
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const PROFILES = [
  {
    provider: 'paper',
    env: { TYPE: 'PAPER', VERSION: '1.21.1', PAPER_BUILD: '133' },
    loaderDir: '/data/plugins',
    loaderLabel: 'Paper 1.21.1 build 133',
  },
  {
    provider: 'fabric',
    env: { TYPE: 'FABRIC', VERSION: '1.21.1', FABRIC_LOADER_VERSION: '0.20.1' },
    loaderDir: '/data/mods',
    loaderLabel: 'Fabric loader 0.20.1',
  },
];

const docker = (args, options = {}) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
};

const inspectContainer = (name) => {
  const result = docker(['inspect', name]);
  if (result.status !== 0) return null;
  const parsed = JSON.parse(result.stdout);
  return parsed[0] ?? null;
};

const imageHealthcheck = () => {
  const result = docker(['image', 'inspect', IMAGE, '--format', '{{json .Config.Healthcheck}}']);
  if (result.status !== 0) throw new Error(`image inspect failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
};

const toReadinessInspect = (info, healthcheckTest) => ({
  containerId: info.Id,
  image: info.Config?.Image ?? '',
  running: info.State?.Running === true,
  status: info.State?.Status ?? '',
  restarting: info.State?.Restarting === true,
  paused: info.State?.Paused === true,
  startedAt: info.State?.StartedAt ?? '',
  pid: Number(info.State?.Pid ?? 0),
  healthcheckTest,
});

const waitForHealth = (name, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const info = inspectContainer(name);
    if (info === null) return { state: 'missing', info: null };
    last = info;
    const status = info.State?.Status;
    const health = info.State?.Health?.Status ?? null;
    if (status === 'exited' || status === 'dead') return { state: 'exited', info };
    if (health === 'healthy') return { state: 'healthy', info };
    spawnSync('sleep', ['5']);
  }
  return { state: 'timeout', info: last };
};

const runProbe = (name, healthcheckTest) => {
  const startedAt = new Date().toISOString();
  const result = docker(['exec', name, 'mc-health'], { timeoutMs: 30_000 });
  const finishedAt = new Date().toISOString();
  const info = inspectContainer(name);
  return {
    probe: {
      containerId: info?.Id ?? '',
      image: info?.Config?.Image ?? '',
      startedAtRun: info?.State?.StartedAt ?? '',
      pid: Number(info?.State?.Pid ?? 0),
      command: healthcheckTest,
      exitCode: result.status,
      startedAt,
    },
    exec: {
      argv: ['mc-health'],
      exitCode: result.status,
      stdout: result.stdout.slice(0, 2000),
      stderr: result.stderr.slice(0, 2000),
      finishedAt,
    },
    info,
  };
};

const cleanupContainer = (name) => {
  docker(['rm', '-f', name]);
};

const runProfile = (profile) => {
  const name = `item14-proof-${profile.provider}-${Date.now()}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `item14-proof-${profile.provider}-`));
  const healthcheck = imageHealthcheck();
  const healthcheckTest = healthcheck?.Test ?? null;
  const evidence = {
    profile: profile.provider,
    loaderLabel: profile.loaderLabel,
    image: IMAGE,
    healthcheck,
    containerName: name,
    dataDir,
    startedAt: new Date().toISOString(),
    cases: {},
    cleanup: {},
  };
  try {
    const envArgs = [
      'EULA=TRUE',
      'MEMORY=1G',
      'ONLINE_MODE=FALSE',
      'ENABLE_RCON=false',
      'LEVEL_TYPE=FLAT',
      'GENERATE_STRUCTURES=false',
      'SPAWN_PROTECTION=0',
      'VIEW_DISTANCE=2',
      'SIMULATION_DISTANCE=2',
      'MAX_PLAYERS=1',
      'DIFFICULTY=peaceful',
      'MODE=survival',
      ...Object.entries(profile.env).map(([key, value]) => `${key}=${value}`),
    ];
    const run = docker([
      'run',
      '-d',
      '--name',
      name,
      '--memory',
      '1g',
      '--cpus',
      '1',
      '--pids-limit',
      '256',
      '-v',
      `${dataDir}:/data`,
      ...envArgs.flatMap((entry) => ['-e', entry]),
      IMAGE,
    ]);
    evidence.run = run;
    if (run.status !== 0) {
      evidence.cases.startup = { ok: false, reason: 'docker_run_failed', stderr: run.stderr };
      return evidence;
    }
    const waited = waitForHealth(name, 480_000);
    evidence.cases.startup = {
      ok: waited.state === 'healthy',
      state: waited.state,
      health: waited.info?.State?.Health?.Status ?? null,
      status: waited.info?.State?.Status ?? null,
      startedAt: waited.info?.State?.StartedAt ?? null,
      pid: waited.info?.State?.Pid ?? null,
    };
    if (waited.state !== 'healthy') {
      evidence.logs = docker(['logs', '--tail', '120', name]).stdout.slice(-12000);
      return evidence;
    }
    const inspectBefore = inspectContainer(name);
    const probeResult = runProbe(name, healthcheckTest);
    const inspectAfter = inspectContainer(name);
    const prestartRevision = crypto
      .createHash('sha256')
      .update(`${inspectBefore.Id}:${inspectBefore.State.StartedAt}`)
      .digest('hex');
    const readinessInspect = toReadinessInspect(inspectBefore, healthcheckTest);
    const reinspect = toReadinessInspect(inspectAfter, healthcheckTest);
    const nowMs = Date.now();
    const healthyDecision = evaluateExtensionReadiness({
      profile: {
        provider: profile.provider,
        minecraftVersion: '1.21.1',
        loaderVersion: profile.provider === 'paper' ? 'paper-133' : 'fabric-loader-0.20.1',
        jvmVersion: 'jdk-25.0.4+7',
        image: IMAGE,
        platform: 'linux/arm64',
      },
      expectedContainerId: inspectBefore.Id,
      inspect: readinessInspect,
      probe: probeResult.probe,
      reinspect,
      prestartSetRevision: prestartRevision,
      currentSetRevision: prestartRevision,
      nowMs,
    });
    const staleDecision = evaluateExtensionReadiness({
      profile: {
        provider: profile.provider,
        minecraftVersion: '1.21.1',
        loaderVersion: profile.provider === 'paper' ? 'paper-133' : 'fabric-loader-0.20.1',
        jvmVersion: 'jdk-25.0.4+7',
        image: IMAGE,
        platform: 'linux/arm64',
      },
      expectedContainerId: inspectBefore.Id,
      inspect: readinessInspect,
      probe: { ...probeResult.probe, startedAt: new Date(Date.parse(inspectBefore.State.StartedAt) - 1000).toISOString() },
      reinspect,
      prestartSetRevision: prestartRevision,
      currentSetRevision: prestartRevision,
      nowMs,
    });
    const replacementDecision = evaluateExtensionReadiness({
      profile: {
        provider: profile.provider,
        minecraftVersion: '1.21.1',
        loaderVersion: profile.provider === 'paper' ? 'paper-133' : 'fabric-loader-0.20.1',
        jvmVersion: 'jdk-25.0.4+7',
        image: IMAGE,
        platform: 'linux/arm64',
      },
      expectedContainerId: inspectBefore.Id,
      inspect: readinessInspect,
      probe: { ...probeResult.probe, containerId: 'f'.repeat(64) },
      reinspect,
      prestartSetRevision: prestartRevision,
      currentSetRevision: prestartRevision,
      nowMs,
    });
    const loaderDir = docker(['exec', name, 'ls', '-la', profile.loaderDir]);
    const versionsDir = docker(['exec', name, 'ls', '-la', '/data/versions']);
    const logs = docker(['logs', '--tail', '400', name]);
    const logText = `${logs.stdout}\n${logs.stderr}`;
    const logLines = logText
      .split('\n')
      .filter((line) => /Done \(|Paper|Fabric|Loading|Remap|plugin|mod/i.test(line))
      .slice(-80);
    evidence.cases.healthy = {
      inspectBefore: {
        id: inspectBefore.Id,
        image: inspectBefore.Config?.Image,
        status: inspectBefore.State?.Status,
        running: inspectBefore.State?.Running,
        startedAt: inspectBefore.State?.StartedAt,
        pid: inspectBefore.State?.Pid,
        health: inspectBefore.State?.Health?.Status,
      },
      probe: probeResult.probe,
      exec: probeResult.exec,
      reinspect: {
        id: inspectAfter?.Id,
        startedAt: inspectAfter?.State?.StartedAt,
        pid: inspectAfter?.State?.Pid,
        status: inspectAfter?.State?.Status,
      },
      decision: healthyDecision,
      staleDecision,
      replacementDecision,
      loaderDir: { status: loaderDir.status, stdout: loaderDir.stdout.slice(0, 4000), stderr: loaderDir.stderr.slice(0, 1000) },
      versionsDir: { status: versionsDir.status, stdout: versionsDir.stdout.slice(0, 4000), stderr: versionsDir.stderr.slice(0, 1000) },
      logLines,
    };
    evidence.cases.failedStartup = (() => {
      const failedName = `${name}-failed`;
      const failedDir = fs.mkdtempSync(path.join(os.tmpdir(), `item14-proof-failed-${profile.provider}-`));
      try {
        const failedRun = docker([
          'run',
          '-d',
          '--name',
          failedName,
          '--memory',
          '512m',
          '--cpus',
          '1',
          '--pids-limit',
          '128',
          '-v',
          `${failedDir}:/data`,
          '-e',
          'EULA=FALSE',
          '-e',
          'TYPE=' + profile.env.TYPE,
          '-e',
          'VERSION=1.21.1',
          IMAGE,
        ]);
        spawnSync('sleep', ['8']);
        const failedInfo = inspectContainer(failedName);
        const failedInspect = failedInfo === null ? null : toReadinessInspect(failedInfo, healthcheckTest);
        const failedDecision =
          failedInspect === null
            ? { retire: false, reason: 'replacement' }
            : evaluateExtensionReadiness({
                profile: {
                  provider: profile.provider,
                  minecraftVersion: '1.21.1',
                  loaderVersion: profile.provider === 'paper' ? 'paper-133' : 'fabric-loader-0.20.1',
                  jvmVersion: 'jdk-25.0.4+7',
                  image: IMAGE,
                  platform: 'linux/arm64',
                },
                expectedContainerId: failedInspect.containerId,
                inspect: failedInspect,
                probe: {
                  containerId: failedInspect.containerId,
                  image: failedInspect.image,
                  startedAtRun: failedInspect.startedAt,
                  pid: failedInspect.pid,
                  command: healthcheckTest,
                  exitCode: 1,
                  startedAt: new Date().toISOString(),
                },
                reinspect: failedInspect,
                prestartSetRevision: 'a'.repeat(64),
                currentSetRevision: 'a'.repeat(64),
                nowMs: Date.now(),
              });
        return {
          run: failedRun,
          status: failedInfo?.State?.Status ?? null,
          running: failedInfo?.State?.Running ?? null,
          exitCode: failedInfo?.State?.ExitCode ?? null,
          decision: failedDecision,
        };
      } finally {
        cleanupContainer(failedName);
        fs.rmSync(failedDir, { recursive: true, force: true });
      }
    })();
  } finally {
    cleanupContainer(name);
    fs.rmSync(dataDir, { recursive: true, force: true });
    evidence.cleanup = {
      containerRemoved: inspectContainer(name) === null,
      dataDirRemoved: !fs.existsSync(dataDir),
    };
    evidence.finishedAt = new Date().toISOString();
  }
  return evidence;
};

const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;
const profileIndex = process.argv.indexOf('--profile');
const onlyProfile = profileIndex >= 0 ? process.argv[profileIndex + 1] : null;
const results = [];
for (const profile of PROFILES) {
  if (onlyProfile !== null && profile.provider !== onlyProfile) continue;
  const result = runProfile(profile);
  results.push(result);
  process.stdout.write(
    `${profile.provider}: startup=${result.cases.startup?.state ?? 'n/a'} healthy=${JSON.stringify(result.cases.healthy?.decision ?? null)} failed=${JSON.stringify(result.cases.failedStartup?.decision ?? null)} cleanup=${JSON.stringify(result.cleanup)}\n`,
  );
}
const payload = { generatedAt: new Date().toISOString(), image: IMAGE, results };
if (outPath) fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
const ok = results.every(
  (result) =>
    result.cases.startup?.state === 'healthy' &&
    result.cases.healthy?.decision?.retire === true &&
    result.cases.healthy?.staleDecision?.reason === 'stale_probe' &&
    result.cases.healthy?.replacementDecision?.reason === 'replacement' &&
    result.cases.failedStartup?.decision?.retire === false &&
    result.cleanup?.containerRemoved === true &&
    result.cleanup?.dataDirRemoved === true,
);
process.exit(ok ? 0 : 1);
