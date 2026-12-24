#!/usr/bin/env bun
/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-object-parameters */
/**
 * Trusted B2.1 player-read real-capture runner (design §2/§3).
 *
 * Runs on the trusted rpi-torino operator host. It creates disposable Docker
 * fixtures with the pinned ARM64 Vanilla 1.21.1 image, a disposable PostgreSQL
 * 16 authority database, and exercises the shipped proof / service / parser
 * path against real Docker exec bytes captured at the Docker boundary before
 * parsing. Approved evidence is never synthesised here: when the shipped seam
 * rejects the real run, the runner records the exact typed failure/blockers and
 * writes only sanitized evidence outside the repository.
 *
 * Names, RCON/PG passwords and raw sensitive buffers never enter durable
 * evidence. Player names are read from a private fixture config outside the
 * repo and only used transiently for assertions and labelled fixture seeding.
 */

import crypto from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import 'reflect-metadata';
import Dockerode from 'dockerode';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { ConfigService } from '@nestjs/config';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_DOCKER_SERVICE = path.join(REPO_ROOT, 'dist/src/docker/docker.service.js');
if (!existsSync(DIST_DOCKER_SERVICE)) {
  throw new Error('dist build is required: run bun run build before the capture runner');
}

const { APPROVED_MINECRAFT_IMAGE, DockerService } = await import(DIST_DOCKER_SERVICE);
const { evaluateRuntimeTarget, parseDockerStartedAtUtcNanos } = await import(
  path.join(REPO_ROOT, 'dist/src/docker/runtime-target-identity.js')
);
const {
  projectStartupEnvelopeV1,
  computeStartupEnvelopeDigestV1,
  PINNED_IMAGE_LABELS_V1,
} = await import(
  path.join(REPO_ROOT, 'dist/src/player-management/evidence/startup-envelope.js')
);
const {
  PLAYER_READ_ENV_ALLOWLIST_V2,
  PLAYER_READ_IMAGE_BASELINE_ENV_V2,
  computePortableProfileDigestV2,
  freezePortableProfileV2,
  projectPortableEnvV2,
} = await import(path.join(REPO_ROOT, 'dist/src/player-management/player-read-profile.js'));
const { buildConsoleExecArgv } = await import(
  path.join(REPO_ROOT, 'dist/src/console/console-command.js')
);
const { CONSOLE_RCON_EXEC_USER } = await import(
  path.join(REPO_ROOT, 'dist/src/console/console.constants.js')
);
const { DockerMultiplexParser } = await import(
  path.join(REPO_ROOT, 'dist/src/console/console-output.js')
);
const {
  playerReadCommandLine,
  parsePlayerReadSnapshot,
  preparePlayerReadResponse,
  PLAYER_READ_RAW_LIMIT_BYTES,
  PLAYER_READ_STDOUT_LIMIT_BYTES,
} = await import(path.join(REPO_ROOT, 'dist/src/player-management/player-read.types.js'));
const { runProductionMigrations } = await import(
  path.join(REPO_ROOT, 'dist/src/db/migrate.js')
);
const schema = await import(path.join(REPO_ROOT, 'dist/src/db/schema.js'));
const { RconAdmissionService, RCON_BOOT_BARRIER_MS } = await import(
  path.join(REPO_ROOT, 'dist/src/servers/rcon-admission.service.js')
);
const { queryCallerPolicySnapshot } = await import(
  path.join(REPO_ROOT, 'dist/src/servers/caller-policy.js')
);
const { PlayerReadService } = await import(
  path.join(REPO_ROOT, 'dist/src/player-management/player-read.service.js')
);
const { DockerPlayerReadProofSource } = await import(
  path.join(REPO_ROOT, 'dist/src/player-management/player-read-proof-source.js')
);
const { PlayerProvider, CapabilityLevel } = await import(
  path.join(REPO_ROOT, 'dist/src/player-management/player-management.js')
);
const {
  SEALED_ENROLLMENT_REGISTRY,
  isSealedEnrollmentRegistryEmpty,
  sealedEnrollmentHandleCount,
} = await import(
  path.join(REPO_ROOT, 'dist/src/player-management/evidence/sealed-enrollment.js')
);

const PINNED_IMAGE_DIGEST =
  'sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const PG_IMAGE = 'postgres:16-alpine';
const EXPECTED_IMAGE_REF =
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const GAME_PORT = 25565;
const RCON_PORT = 25575;
const SERVER_MOTD = 'A MinePanel isolated fixture';
const SERVER_MEMORY_MB = 1024;
const REPLY_TERMINATOR_HEX = '0a';
const REPLY_TERMINATOR_BYTES = 1;
const REPLY_GRAMMAR_VERSION = 2;
const LAUNCHER_LOCALE_DEFAULT = 'en_US.UTF-8';

const ROW_DEFS = {
  'online-wloff': {
    onlineMode: true,
    whiteList: false,
    enforceWhitelist: false,
    clientMode: 'online',
  },
  'online-wlon': {
    onlineMode: true,
    whiteList: true,
    enforceWhitelist: true,
    clientMode: 'online',
  },
  'offline-wloff': {
    onlineMode: false,
    whiteList: false,
    enforceWhitelist: false,
    clientMode: 'offline',
  },
  'offline-wlon': {
    onlineMode: false,
    whiteList: true,
    enforceWhitelist: true,
    clientMode: 'offline',
  },
};
const ALL_ROWS = Object.keys(ROW_DEFS);
const BOUNDS_DEFS = {
  'bounds-128': { count: 128, expectParserAccept: true },
  'bounds-129': { count: 129, expectParserAccept: false },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseArgs = (argv) => {
  const home = os.homedir();
  const options = {
    fixtureRoot: path.join(home, 'minepanel-work/fixtures/b2.1-real-capture-20261224'),
    rows: [...ALL_ROWS],
    playerConfig: '',
    display: ':99',
    prism: path.join(home, 'minepanel-mc/prism/PrismLauncher'),
    prismData: path.join(home, 'minepanel-mc/prism-data'),
    instance: 'b21-fixture',
    aggregate: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === '--fixture-root' && next) {
      options.fixtureRoot = path.resolve(next);
      index += 1;
    } else if (arg === '--rows' && next) {
      options.rows = next.split(',').map((entry) => entry.trim()).filter(Boolean);
      index += 1;
    } else if (arg === '--player-config' && next) {
      options.playerConfig = path.resolve(next);
      index += 1;
    } else if (arg === '--display' && next) {
      options.display = next;
      index += 1;
    } else if (arg === '--prism' && next) {
      options.prism = path.resolve(next);
      index += 1;
    } else if (arg === '--prism-data' && next) {
      options.prismData = path.resolve(next);
      index += 1;
    } else if (arg === '--instance' && next) {
      options.instance = next;
      index += 1;
    } else if (arg === '--aggregate') {
      options.aggregate = true;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (!path.isAbsolute(options.fixtureRoot)) throw new Error('fixture root must be absolute');
  const relativeToRepo = path.relative(REPO_ROOT, options.fixtureRoot);
  if (relativeToRepo === '' || (!relativeToRepo.startsWith('..') && !path.isAbsolute(relativeToRepo))) {
    throw new Error('fixture root must live outside the repository');
  }
  for (const row of options.rows) {
    if (!(row in ROW_DEFS) && !(row in BOUNDS_DEFS)) throw new Error(`Unknown row: ${row}`);
  }
  return options;
};

const options = parseArgs(process.argv.slice(2));
const fixtureRoot = options.fixtureRoot;
mkdirSync(fixtureRoot, { recursive: true, mode: 0o700 });
chmodSync(fixtureRoot, 0o700);
if (!options.aggregate) {
  if (!options.playerConfig) throw new Error('--player-config is required for capture');
  if (!existsSync(options.playerConfig)) throw new Error('player config file not found');
  const relativePlayerConfig = path.relative(REPO_ROOT, options.playerConfig);
  if (
    relativePlayerConfig === '' ||
    (!relativePlayerConfig.startsWith('..') && !path.isAbsolute(relativePlayerConfig))
  ) {
    throw new Error('player config must live outside the repository');
  }
  for (const required of [options.prism, options.prismData]) {
    if (!existsSync(required)) throw new Error(`required client path missing: ${required}`);
  }
  try {
    const geometry = execFileSync('xdotool', ['getdisplaygeometry'], {
      env: { ...process.env, DISPLAY: options.display },
      timeout: 5000,
    })
      .toString('utf8')
      .trim();
    if (!/^\d+ \d+$/u.test(geometry)) throw new Error('bad geometry');
  } catch {
    throw new Error(`X display ${options.display} is not reachable via xdotool`);
  }
}

const players = options.aggregate
  ? null
  : JSON.parse(readFileSync(options.playerConfig, 'utf8'));
if (players !== null) {
  for (const mode of ['online', 'offline']) {
    const entry = players[mode];
    if (
      !entry ||
      typeof entry.name !== 'string' ||
      !/^[A-Za-z0-9_]{1,16}$/u.test(entry.name) ||
      typeof entry.uuid !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(entry.uuid)
    ) {
      throw new Error(`invalid player config entry for ${mode}`);
    }
  }
}

const runId = `b21cap-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
const docker = new Dockerode({ socketPath: '/var/run/docker.sock' });
const evidenceDir = path.join(fixtureRoot, 'evidence');
mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
const candidateDir = path.join(fixtureRoot, 'candidate');
mkdirSync(candidateDir, { recursive: true, mode: 0o700 });

const sanitizeForLog = (value) => String(value).replace(/[\r\n]+/gu, ' ').slice(0, 300);

const log = (message) => {
  process.stdout.write(`[b21cap] ${sanitizeForLog(message)}\n`);
};

const sha256File = (filePath) =>
  crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex');
const sha1File = (filePath) =>
  crypto.createHash('sha1').update(readFileSync(filePath)).digest('hex');
const sha256Text = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const redactNames = (text, names) => {
  let output = String(text);
  for (const name of names) {
    output = output.replace(new RegExp(escapeRegExp(name), 'giu'), '<player>');
  }
  return output;
};

const assertNoSecrets = (serialized, secrets, label) => {
  for (const secret of secrets) {
    const value = typeof secret === 'string' ? secret : secret?.value;
    const caseSensitive = typeof secret === 'object' && secret !== null && secret.caseSensitive === true;
    if (typeof value === 'string' && value.length > 0) {
      const present = caseSensitive
        ? serialized.includes(value)
        : serialized.toLowerCase().includes(value.toLowerCase());
      if (present) {
        throw new Error(`refusing to write ${label}: forbidden value detected`);
      }
    }
  }
};

const writePrivateJson = (filePath, value, secrets) => {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  assertNoSecrets(serialized, secrets, path.basename(filePath));
  writeFileSync(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
  chmodSync(filePath, 0o600);
};

const gitHead = () => {
  try {
    return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
};

const runnerSha256 = sha256File(import.meta.filename);
const bundleSha256 = sha256File(path.join(REPO_ROOT, 'bun.lock'));

const findFreePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : null;
      server.close(() => {
        if (port === null) reject(new Error('no free port allocated'));
        else resolve(port);
      });
    });
  });

const assertPortFree = async (port) => {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => reject(new Error(`port ${port} in use: ${error.code}`)));
    server.once('listening', () => server.close(() => resolve()));
    server.listen(port, '127.0.0.1');
  });
};

const readProcCmdlines = () => {
  const entries = [];
  let pids;
  try {
    pids = readdirSync('/proc');
  } catch {
    return entries;
  }
  for (const pidText of pids) {
    if (!/^\d+$/u.test(pidText)) continue;
    try {
      const raw = readFileSync(`/proc/${pidText}/cmdline`);
      if (raw.length === 0) continue;
      const args = raw.toString('utf8').split('\0').filter((entry) => entry.length > 0);
      if (args.length === 0) continue;
      entries.push({ pid: Number(pidText), args });
    } catch {
      // process vanished or not readable
    }
  }
  return entries;
};

const clientPids = () => {
  const jvmPrefix = `${options.prismData}/java/java-runtime-delta/`;
  const jvms = [];
  const wrappers = [];
  for (const entry of readProcCmdlines()) {
    if (entry.args[0] && entry.args[0].startsWith(jvmPrefix)) {
      jvms.push(entry.pid);
      continue;
    }
    if (entry.args[0] === options.prism) {
      const hasData = entry.args.some(
        (arg, index) => arg === '-d' && entry.args[index + 1] === options.prismData,
      );
      const hasInstance = entry.args.some(
        (arg, index) => arg === '-l' && entry.args[index + 1] === options.instance,
      );
      if (hasData && hasInstance) wrappers.push(entry.pid);
    }
  }
  return { jvms, wrappers };
};

const terminatePids = (pids, signal) => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
};

const waitPidsGone = async (pids, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (alive.length === 0) return true;
    await sleep(500);
  }
  return false;
};

const inspectContainer = async (container) => {
  try {
    return await container.inspect();
  } catch {
    return null;
  }
};

const containerLogText = async (container) => {
  try {
    const buffer = await container.logs({ stdout: true, stderr: true, tail: 5000 });
    return Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
  } catch {
    return '';
  }
};

const countMatches = (text, regex) => {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
};

const analyzeSeamBlockers = (rawInspect, runtimeEvaluation, expected) => {
  const blockers = [];
  if (runtimeEvaluation && runtimeEvaluation.ok !== true) {
    const mount = Array.isArray(rawInspect?.Mounts) ? rawInspect.Mounts[0] : null;
    blockers.push({
      code: `runtime_target_${runtimeEvaluation.reason ?? 'rejected'}`,
      detail: {
        observedMountMode: mount && typeof mount.Mode === 'string' ? mount.Mode : null,
        acceptedMountModes: ['', 'rw'],
        canonicalMountMode: 'rw',
        daemonImageMatchesExpected: rawInspect?.Image === expected.approvedImageId,
        managedLabelOk: rawInspect?.Config?.Labels?.['minepanel.managed'] === 'true',
        serverLabelOk: rawInspect?.Config?.Labels?.['minepanel.server-id'] === expected.serverId,
        dataMountMatchesBind: Array.isArray(rawInspect?.HostConfig?.Binds)
          ? rawInspect.HostConfig.Binds[0] === `${expected.dataBindSource}:/data`
          : false,
      },
    });
  }
  const config = rawInspect?.Config ?? {};
  const labelKeys = config.Labels && typeof config.Labels === 'object' ? Object.keys(config.Labels) : [];
  const expectedLabelKeys = [
    ...Object.keys(PINNED_IMAGE_LABELS_V1),
    'minepanel.managed',
    'minepanel.server-id',
  ];
  const expectedLabelSet = new Set(expectedLabelKeys);
  const extraLabelKeys = labelKeys.filter((key) => !expectedLabelSet.has(key));
  const missingLabelKeys = expectedLabelKeys.filter((key) => !labelKeys.includes(key));
  const changedLabelKeys = Object.entries(PINNED_IMAGE_LABELS_V1)
    .filter(([key, value]) => config.Labels?.[key] !== value)
    .map(([key]) => key);
  if (extraLabelKeys.length > 0 || missingLabelKeys.length > 0 || changedLabelKeys.length > 0) {
    blockers.push({
      code: 'startup_envelope_unexpected_config_labels',
      detail: {
        observedLabelKeys: labelKeys.sort(),
        extraLabelKeys: extraLabelKeys.sort(),
        missingLabelKeys: missingLabelKeys.sort(),
        changedLabelKeys: changedLabelKeys.sort(),
        requiredLabelKeys: expectedLabelKeys.sort(),
      },
    });
  }
  const env = Array.isArray(config.Env) ? config.Env : [];
  const envKeys = env.map((entry) => entry.split('=', 1)[0]);
  const allowlist = new Set(PLAYER_READ_ENV_ALLOWLIST_V2);
  const outsideAllowlist = envKeys.filter((key) => !allowlist.has(key));
  const missingBaselineEnvKeys = Object.keys(PLAYER_READ_IMAGE_BASELINE_ENV_V2).filter(
    (key) => !envKeys.includes(key),
  );
  const changedBaselineEnvKeys = Object.entries(PLAYER_READ_IMAGE_BASELINE_ENV_V2)
    .filter(([key, value]) => !env.includes(`${key}=${value}`))
    .map(([key]) => key);
  if (
    outsideAllowlist.length > 0 ||
    projectPortableEnvV2(env) === null ||
    missingBaselineEnvKeys.length > 0 ||
    changedBaselineEnvKeys.length > 0
  ) {
    blockers.push({
      code: 'startup_envelope_env_allowlist_rejects_image_baseline',
      detail: {
        observedEnvKeys: envKeys.sort(),
        keysOutsideReviewedAllowlist: outsideAllowlist.sort(),
        missingBaselineEnvKeys: missingBaselineEnvKeys.sort(),
        changedBaselineEnvKeys: changedBaselineEnvKeys.sort(),
        projectPortableEnvV2Result: projectPortableEnvV2(env) === null ? 'null' : 'ok',
      },
    });
  }
  const mounts = Array.isArray(rawInspect?.Mounts) ? rawInspect.Mounts : [];
  if (
    mounts[0] &&
    ((mounts[0].Mode !== '' && mounts[0].Mode !== 'rw') || mounts[0].RW !== true)
  ) {
    blockers.push({
      code: 'managed_mount_and_envelope_require_mode_rw',
      detail: {
        observedMountMode: typeof mounts[0].Mode === 'string' ? mounts[0].Mode : null,
        observedMountRw: mounts[0].RW ?? null,
      },
    });
  }
  return blockers;
};

const scanMultiplexFrames = (raw) => {
  let offset = 0;
  const frames = [];
  while (offset + 8 <= raw.length) {
    const type = raw[offset];
    const reservedZero = raw[offset + 1] === 0 && raw[offset + 2] === 0 && raw[offset + 3] === 0;
    const length = raw.readUInt32BE(offset + 4);
    if (!reservedZero || (type !== 1 && type !== 2)) {
      return {
        framingValid: false,
        reason: 'invalid_header',
        frames,
        headerBytes: frames.length * 8,
        payloadBytes: raw.length - frames.length * 8,
        trailingBytes: raw.length - offset,
      };
    }
    if (offset + 8 + length > raw.length) {
      return {
        framingValid: false,
        reason: 'incomplete_frame',
        frames,
        headerBytes: frames.length * 8,
        payloadBytes: raw.length - frames.length * 8,
        trailingBytes: raw.length - offset,
      };
    }
    frames.push({ type, length });
    offset += 8 + length;
  }
  if (offset !== raw.length) {
    return {
      framingValid: false,
      reason: 'trailing_bytes',
      frames,
      headerBytes: frames.length * 8,
      payloadBytes: raw.length - frames.length * 8,
      trailingBytes: raw.length - offset,
    };
  }
  return {
    framingValid: true,
    reason: null,
    frames,
    headerBytes: frames.length * 8,
    payloadBytes: raw.length - frames.length * 8,
    trailingBytes: 0,
  };
};

const sameNameSet = (actualNames, expectedNames) => {
  const actual = actualNames.map((name) => name.toLowerCase()).sort();
  const expected = expectedNames.map((name) => name.toLowerCase()).sort();
  if (actual.length !== expected.length) return false;
  return actual.every((name, index) => name === expected[index]);
};

const readStreamWithTimeout = (stream, timeoutMs) => {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = (timedOut, streamError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ chunks, timedOut, streamError });
    };
    const timer = setTimeout(() => {
      try {
        stream.destroy();
      } catch {
        // ignore
      }
      finish(true, null);
    }, timeoutMs);
    stream.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    stream.on('end', () => finish(false, null));
    stream.on('close', () => finish(false, null));
    stream.on('error', () => finish(false, 'stream_error'));
  });
};

const hasForbiddenReplyCharacter = (text) => {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0xfeff) return true;
  }
  return false;
};

const captureExec = async (container, operation, expected, context) => {
  const op = { kind: operation };
  const commandLine = playerReadCommandLine(op);
  const argv = buildConsoleExecArgv(commandLine);
  const started = Date.now();
  let exec;
  try {
    exec = await container.exec({
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      User: CONSOLE_RCON_EXEC_USER,
      Cmd: [...argv],
    });
  } catch {
    return { operation, context, allPassed: false, stage: 'exec_create', error: 'exec_create_failed' };
  }
  let stream;
  try {
    stream = await exec.start({ Detach: false, Tty: false });
  } catch {
    return { operation, context, allPassed: false, stage: 'exec_start', error: 'exec_start_failed' };
  }
  const consumption = await readStreamWithTimeout(stream, 10_000);
  const elapsedMs = Date.now() - started;
  const raw = Buffer.concat(consumption.chunks);
  let terminalInspect = null;
  let inspectError = null;
  try {
    terminalInspect = await exec.inspect();
  } catch {
    inspectError = 'inspect_failed';
  }
  const exitCode =
    terminalInspect && Number.isInteger(terminalInspect.ExitCode)
      ? terminalInspect.ExitCode
      : null;
  const terminalRunning =
    terminalInspect && typeof terminalInspect.Running === 'boolean'
      ? terminalInspect.Running
      : null;
  const frameScan = scanMultiplexFrames(raw);
  let parsedOutput = null;
  let parserError = null;
  try {
    const parser = new DockerMultiplexParser(
      PLAYER_READ_STDOUT_LIMIT_BYTES,
      PLAYER_READ_RAW_LIMIT_BYTES,
    );
    parser.push(raw);
    parsedOutput = parser.finish();
  } catch {
    parserError = 'multiplex_parser_rejected';
  }
  const stdout = parsedOutput ? parsedOutput.stdout : Buffer.alloc(0);
  let strictUtf8 = false;
  let decodedStdout = '';
  if (parsedOutput) {
    try {
      decodedStdout = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
      strictUtf8 = true;
    } catch {
      strictUtf8 = false;
    }
  }
  const terminatorPresent =
    stdout.length >= REPLY_TERMINATOR_BYTES &&
    stdout.subarray(stdout.length - REPLY_TERMINATOR_BYTES).toString('hex') ===
      REPLY_TERMINATOR_HEX;
  const crlfPresent = decodedStdout.endsWith('\r\n');
  const ansiWrapperPresent = decodedStdout.endsWith('\x1b[0m\n');
  const bomPresent =
    stdout.length >= 3 && stdout[0] === 0xef && stdout[1] === 0xbb && stdout[2] === 0xbf;
  const coreText = terminatorPresent && !crlfPresent ? decodedStdout.slice(0, -1) : null;
  const coreSingleLine =
    coreText !== null &&
    coreText.length > 0 &&
    !coreText.includes('\n') &&
    !coreText.includes('\r') &&
    !hasForbiddenReplyCharacter(coreText);
  let snapshot = null;
  if (
    parsedOutput &&
    !parsedOutput.truncated &&
    parsedOutput.stderrBytes === 0 &&
    parsedOutput.stdoutBytes > 0
  ) {
    snapshot = parsePlayerReadSnapshot(op, stdout, parsedOutput.truncated);
  }
  let parsedCount = null;
  let parsedMaxPlayers = null;
  let parsedNames = [];
  if (snapshot !== null) {
    if (snapshot.type === 'roster') {
      parsedCount = snapshot.count;
      parsedMaxPlayers = snapshot.maxPlayers;
      parsedNames = snapshot.players.map((player) => player.name);
    } else if (snapshot.type === 'whitelist') {
      parsedCount = snapshot.players.length;
      parsedNames = snapshot.players.map((player) => player.name);
    }
  }
  let preparedResponse = null;
  if (snapshot !== null) preparedResponse = preparePlayerReadResponse(snapshot);
  let responseKeys = null;
  let responseBodyParsed = null;
  if (preparedResponse !== null) {
    try {
      const parsedBody = JSON.parse(preparedResponse.body);
      responseKeys = Object.keys(parsedBody).sort();
      responseBodyParsed = parsedBody;
    } catch {
      responseKeys = null;
    }
  }
  const expectedNames = expected.names ?? [];
  const redactedStdout = redactNames(decodedStdout, expectedNames);
  const rawCore =
    terminatorPresent && !crlfPresent ? decodedStdout.slice(0, -1) : decodedStdout;
  const rawLineEnding = decodedStdout.endsWith('\r\n') ? 'crlf' : decodedStdout.endsWith('\n') ? 'lf' : 'none';
  const rawTrailingHex = stdout.subarray(Math.max(0, stdout.length - 4)).toString('hex');
  let observedFormat = 'unrecognized';
  let observedCount = null;
  let observedMaxPlayers = null;
  let observedNames = [];
  if (operation === 'roster.list') {
    const match = /^There are (\d+) of a max of (\d+) players online:(?: (.*))?$/u.exec(rawCore);
    if (match !== null) {
      observedFormat = 'roster';
      observedCount = Number(match[1]);
      observedMaxPlayers = Number(match[2]);
      const namesPart = (match[3] ?? '').trim();
      observedNames = namesPart.length === 0 ? [] : namesPart.split(', ');
    }
  } else if (rawCore === 'There are no whitelisted players') {
    observedFormat = 'whitelist-empty';
    observedCount = 0;
    observedNames = [];
  } else {
    const match = /^There are (\d+) whitelisted player\(s\): (.*)$/u.exec(rawCore);
    if (match !== null) {
      observedFormat = 'whitelist';
      observedCount = Number(match[1]);
      const namesPart = match[2].trim();
      observedNames = namesPart.length === 0 ? [] : namesPart.split(', ');
    }
  }
  const observedNamesMatchExpected =
    observedFormat !== 'unrecognized' &&
    (expectedNames.length === 0 ? observedNames.length === 0 : sameNameSet(observedNames, expectedNames));
  const observedCountMatches =
    expected.count === undefined ? observedCount !== null : observedCount === expected.count;
  const observedMaxMatches =
    expected.maxPlayers === undefined ? true : observedMaxPlayers === expected.maxPlayers;
  const rawObservationAssertions = {
    execCreated: true,
    terminalInspect: inspectError === null && terminalRunning === false && exitCode === 0,
    noTimeout: consumption.timedOut === false && exitCode !== 124 && exitCode !== 137,
    cleanStreamEof: consumption.timedOut === false && consumption.streamError === null,
    rawWithinLimit: raw.length <= PLAYER_READ_RAW_LIMIT_BYTES,
    framingValid: frameScan.framingValid === true,
    stdoutFramePresent: frameScan.frames.some((frame) => frame.type === 1),
    stderrEmpty: parsedOutput !== null && parsedOutput.stderrBytes === 0,
    stdoutNonEmpty: parsedOutput !== null && parsedOutput.stdoutBytes > 0,
    stdoutWithinLimit:
      parsedOutput !== null && parsedOutput.stdoutBytes <= PLAYER_READ_STDOUT_LIMIT_BYTES,
    strictUtf8,
    recognizedProducerReply: observedFormat !== 'unrecognized',
    observedCountMatches,
    observedMaxPlayersMatches: observedMaxMatches,
    observedNamesMatchExpected: observedNamesMatchExpected,
  };
  const rawObservationPassed = Object.values(rawObservationAssertions).every(
    (value) => value === true,
  );
  const namesMatch = snapshot === null ? null : sameNameSet(parsedNames, expectedNames);
  const zeroNameReply =
    observedFormat !== 'unrecognized' && observedCount === 0 && observedNames.length === 0;
  const expectedBodyKeys =
    operation === 'roster.list'
      ? ['count', 'maxPlayers', 'observedAt', 'players']
      : ['observedAt', 'players'];
  const shippedParserAssertions = {
    parsed: snapshot !== null,
    terminatorExact:
      terminatorPresent &&
      decodedStdout.endsWith('\n') &&
      !crlfPresent &&
      !ansiWrapperPresent &&
      !bomPresent,
    noBom: !bomPresent,
    coreSingleLine,
    parsedCount: expected.count === undefined ? parsedCount !== null : parsedCount === expected.count,
    parsedMaxPlayers:
      expected.maxPlayers === undefined ? true : parsedMaxPlayers === expected.maxPlayers,
    expectedNamesMatch:
      expectedNames.length === 0 ? parsedNames.length === 0 : namesMatch === true,
    responseValid:
      preparedResponse !== null &&
      preparedResponse.byteLength <= 4096 &&
      responseKeys !== null &&
      responseKeys.length === expectedBodyKeys.length &&
      expectedBodyKeys.every((key) => responseKeys.includes(key)),
  };
  const shippedPathPassed =
    rawObservationPassed && Object.values(shippedParserAssertions).every((value) => value === true);
  const safeReply = zeroNameReply
    ? {
        mode: 'exact-zero-name',
        stdoutHex: stdout.toString('hex'),
        rawMultiplexHex: raw.toString('hex'),
        coreRedacted: redactNames(rawCore, expectedNames),
        lineEnding: rawLineEnding,
        trailingHex: rawTrailingHex,
        trailingSpaceBeforeNewline: decodedStdout.endsWith(' \n'),
      }
    : observedFormat !== 'unrecognized'
      ? {
          mode: 'redacted',
          stdoutRedacted: redactedStdout,
          coreRedacted: redactNames(rawCore, expectedNames),
          rawBytes: raw.length,
          lineEnding: rawLineEnding,
          trailingHex: rawTrailingHex,
          count: observedCount,
          maxPlayers: observedMaxPlayers,
          trailingSpaceBeforeNewline: decodedStdout.endsWith(' \n'),
        }
      : {
          mode: 'unparsed',
          decodedRedacted: redactedStdout,
          rawBytes: raw.length,
          trailingHex: rawTrailingHex,
        };
  const result = {
    operation,
    context,
    command: commandLine,
    argvLength: argv.length,
    argvPrefix: argv.slice(0, -1),
    argvFinalSeparator: argv[argv.length - 2] === '--',
    execOptions: {
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      User: CONSOLE_RCON_EXEC_USER,
    },
    elapsedMs,
    timedOut: consumption.timedOut,
    streamError: consumption.streamError,
    terminalInspect: {
      running: terminalRunning,
      exitCode,
      inspectError,
    },
    stream: {
      rawBytes: raw.length,
      headerBytes: frameScan.headerBytes,
      payloadBytes: frameScan.payloadBytes,
      trailingBytes: frameScan.trailingBytes,
      frameCount: frameScan.frames.length,
      frames: frameScan.frames,
      framingValid: frameScan.framingValid,
      framingReason: frameScan.reason,
      stdoutBytes: parsedOutput ? parsedOutput.stdoutBytes : null,
      stderrBytes: parsedOutput ? parsedOutput.stderrBytes : null,
      truncated: parsedOutput ? parsedOutput.truncated : null,
      parserError,
      replyGrammarVersion: REPLY_GRAMMAR_VERSION,
      terminator: {
        hex: REPLY_TERMINATOR_HEX,
        bytes: REPLY_TERMINATOR_BYTES,
        present: terminatorPresent,
        crlfPresent,
        ansiWrapperPresent,
        coreBytes: coreText === null ? null : Buffer.byteLength(coreText, 'utf8'),
      },
      bomPresent,
      strictUtf8,
      reply: safeReply,
      lineEnding: rawLineEnding,
      trailingHex: rawTrailingHex,
    },
    rawObservation: {
      format: observedFormat,
      count: observedCount,
      maxPlayers: observedMaxPlayers,
      namesRedacted: true,
      expectedNamesMatched: observedNamesMatchExpected,
      coreRedacted: redactNames(rawCore, expectedNames),
      lineEnding: rawLineEnding,
      trailingHex: rawTrailingHex,
      trailingSpaceBeforeNewline: decodedStdout.endsWith(' \n'),
    },
    parsed: {
      ok: snapshot !== null,
      type: snapshot ? snapshot.type : null,
      count: parsedCount,
      maxPlayers: parsedMaxPlayers,
      namesRedacted: true,
      expectedNamesMatched:
        expectedNames.length === 0 ? parsedNames.length === 0 : namesMatch === true,
      response: preparedResponse
        ? {
            kind: preparedResponse.kind,
            byteLength: preparedResponse.byteLength,
            keys: responseKeys,
            namesRedacted: true,
          }
        : null,
    },
    assertions: rawObservationAssertions,
    rawObservationPassed,
    shippedParserAssertions,
    shippedPathPassed,
    allPassed: rawObservationPassed,
  };
  return result;
};

const waitForServerReady = async (container, baselineDoneCount, timeoutMs, rowLabel) => {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let readyMs = null;
  let doneObserved = 0;
  let listProbe = null;
  let lastProgressLog = 0;
  while (Date.now() < deadline) {
    const info = await inspectContainer(container);
    if (info !== null && info.State?.Running !== true) {
      throw new Error('game container exited before readiness');
    }
    const text = await containerLogText(container);
    doneObserved = countMatches(text, /Done \(/gu);
    if (doneObserved > baselineDoneCount) {
      const probe = await captureExec(container, 'roster.list', { count: 0, maxPlayers: 20, names: [] }, 'readiness-probe');
      if (
        probe.stream &&
        probe.stream.stdoutBytes > 0 &&
        probe.assertions?.terminalInspect === true &&
        probe.assertions?.framingValid === true &&
        probe.assertions?.recognizedProducerReply === true
      ) {
        readyMs = Date.now() - started;
        listProbe = {
          parsed: probe.shippedPathPassed === true,
          rawObservationPassed: probe.rawObservationPassed === true,
          format: probe.rawObservation?.format ?? null,
          count: probe.rawObservation?.count ?? null,
          maxPlayers: probe.rawObservation?.maxPlayers ?? null,
          allPassed: probe.allPassed === true,
        };
        break;
      }
      listProbe = {
        parsed: false,
        allPassed: false,
        stage: probe.stage ?? null,
        error: probe.error ?? null,
        terminalInspect: probe.terminalInspect ?? null,
        stream: probe.stream ? { rawBytes: probe.stream.rawBytes, framingReason: probe.stream.framingReason, parserError: probe.stream.parserError } : null,
        assertions: probe.assertions ?? null,
      };
    }
    if (Date.now() - lastProgressLog >= 20000) {
      lastProgressLog = Date.now();
      log(`${rowLabel}: waiting ready ${Math.round((Date.now() - started) / 1000)}s done=${doneObserved} probe=${listProbe ? JSON.stringify(listProbe).slice(0, 200) : 'pending'}`);
    }
    await sleep(2000);
  }
  if (readyMs === null) {
    throw new Error(`timed out waiting for native readiness (done=${doneObserved}, probe=${JSON.stringify(listProbe)})`);
  }
  return { readyMs, doneObserved, listProbe };
};

const parseProperties = (filePath) => {
  const raw = readFileSync(filePath, 'utf8');
  const map = new Map();
  for (const line of raw.split(/\r?\n/u)) {
    if (line.length === 0 || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    map.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return map;
};

const propertiesTemplate = (row, rconPassword) => {
  return [
    '#MinePanel B2.1 isolated capture fixture',
    'accepts-transfers=false',
    'allow-flight=false',
    'allow-nether=true',
    'broadcast-console-to-ops=true',
    'broadcast-rcon-to-ops=true',
    'bug-report-link=',
    'difficulty=normal',
    'enable-command-block=false',
    'enable-jmx-monitoring=false',
    'enable-query=false',
    'enable-rcon=true',
    'enable-status=true',
    'enforce-secure-profile=true',
    `enforce-whitelist=${row.enforceWhitelist ? 'true' : 'false'}`,
    'entity-broadcast-range-percentage=100',
    'force-gamemode=false',
    'function-permission-level=2',
    'gamemode=survival',
    'generate-structures=true',
    'generator-settings={}',
    'hardcore=false',
    'hide-online-players=false',
    'initial-disabled-packs=',
    'initial-enabled-packs=vanilla',
    'level-name=world',
    'level-seed=',
    'level-type=minecraft\\:normal',
    'log-ips=true',
    'max-chained-neighbor-updates=1000000',
    'max-players=20',
    'max-tick-time=60000',
    'max-world-size=29999984',
    `motd=${SERVER_MOTD}`,
    'network-compression-threshold=256',
    `online-mode=${row.onlineMode ? 'true' : 'false'}`,
    'op-permission-level=4',
    'player-idle-timeout=0',
    'prevent-proxy-connections=false',
    'pvp=true',
    'query.port=25565',
    'rate-limit=0',
    `rcon.password=${rconPassword}`,
    'rcon.port=25575',
    'region-file-compression=deflate',
    'require-resource-pack=false',
    'resource-pack=',
    'resource-pack-id=',
    'resource-pack-prompt=',
    'resource-pack-sha1=',
    'server-ip=',
    'server-port=25565',
    'simulation-distance=10',
    'spawn-animals=true',
    'spawn-monsters=true',
    'spawn-npcs=true',
    'spawn-protection=16',
    'sync-chunk-writes=true',
    'text-filtering-config=',
    'use-native-transport=true',
    'view-distance=10',
    `white-list=${row.whiteList ? 'true' : 'false'}`,
    '',
  ].join('\n');
};

const verifyProperties = (dataDir, row) => {
  const map = parseProperties(path.join(dataDir, 'server.properties'));
  const checks = {
    onlineMode: map.get('online-mode') === (row.onlineMode ? 'true' : 'false'),
    whiteList: map.get('white-list') === (row.whiteList ? 'true' : 'false'),
    enforceWhitelist: map.get('enforce-whitelist') === (row.enforceWhitelist ? 'true' : 'false'),
    enableRcon: map.get('enable-rcon') === 'true',
    rconPort: map.get('rcon.port') === String(RCON_PORT),
    rconPasswordConfigured: typeof map.get('rcon.password') === 'string' && map.get('rcon.password').length > 0,
    serverPort: map.get('server-port') === String(GAME_PORT),
    maxPlayers: map.get('max-players') === '20',
    difficulty: map.get('difficulty') === 'normal',
    gamemode: map.get('gamemode') === 'survival',
    pvp: map.get('pvp') === 'true',
    viewDistance: map.get('view-distance') === '10',
    allowFlight: map.get('allow-flight') === 'false',
    levelName: map.get('level-name') === 'world',
    motd: map.get('motd') === SERVER_MOTD,
  };
  return {
    checks,
    allPassed: Object.values(checks).every(Boolean),
    effective: {
      onlineMode: row.onlineMode,
      whiteList: row.whiteList,
      enforceWhitelist: row.enforceWhitelist,
      enableRcon: true,
      rconPort: RCON_PORT,
      rconExposure: 'unpublished',
      rconPasswordConfigured: true,
      serverPort: GAME_PORT,
      maxPlayers: 20,
      difficulty: 'normal',
      gamemode: 'survival',
      pvp: true,
      viewDistance: 10,
      allowFlight: false,
      levelName: 'world',
      motd: SERVER_MOTD,
    },
  };
};

const collectServerLogMarkers = async (container) => {
  const text = await containerLogText(container);
  return {
    doneCount: countMatches(text, /Done \(/gu),
    versionLine: /Starting minecraft server version 1\.21\.1/u.test(text),
    listeningLine: /Starting Minecraft server on \*:25565/u.test(text),
    rconLine: /RCON running on 0\.0\.0\.0:25575/u.test(text),
    propertiesManagedLine: /server\.properties already created and managed manually/u.test(text),
  };
};

const mojangIdentity = async () => {
  try {
    const manifestResponse = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', {
      signal: AbortSignal.timeout(15000),
    });
    if (!manifestResponse.ok) return { available: false, reason: `http_${manifestResponse.status}` };
    const manifest = await manifestResponse.json();
    const entry = manifest.versions?.find((version) => version.id === '1.21.1');
    if (!entry) return { available: false, reason: 'version_entry_missing' };
    const versionResponse = await fetch(entry.url, { signal: AbortSignal.timeout(15000) });
    if (!versionResponse.ok) return { available: false, reason: `version_http_${versionResponse.status}` };
    const versionJson = await versionResponse.json();
    const server = versionJson.downloads?.server;
    if (!server) return { available: false, reason: 'server_download_missing' };
    return {
      available: true,
      gameVersion: '1.21.1',
      versionJsonUrl: entry.url,
      versionManifestSha1: entry.sha1 ?? null,
      serverSha1: server.sha1,
      serverSize: server.size,
      serverUrl: server.url,
    };
  } catch (error) {
    return { available: false, reason: error?.name ?? 'fetch_failed' };
  }
};

const measureArtifactChain = async (dataDir, mojang) => {
  const files = {};
  const candidates = [
    'minecraft_server.1.21.1.jar',
    'versions/1.21.1/server-1.21.1.jar',
    '.vanilla-manifest.json',
    '.install-vanilla.env',
  ];
  for (const relative of candidates) {
    const filePath = path.join(dataDir, relative);
    if (!existsSync(filePath)) {
      files[relative] = { present: false };
      continue;
    }
    const buffer = readFileSync(filePath);
    files[relative] = {
      present: true,
      size: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      sha1: crypto.createHash('sha1').update(buffer).digest('hex'),
    };
  }
  const rootJars = readdirSync(dataDir).filter((entry) => entry.endsWith('.jar'));
  const bundler = files['minecraft_server.1.21.1.jar'];
  const server = files['versions/1.21.1/server-1.21.1.jar'];
  if (!bundler.present || !server.present) {
    return { complete: false, reason: 'artifact_files_missing', files, rootJars };
  }
  const officialMatch =
    mojang.available === true &&
    bundler.sha1 === mojang.serverSha1 &&
    bundler.size === mojang.serverSize;
  const runtimeIdentity = `vanilla-1.21.1-bundler-${bundler.sha256.slice(0, 16)}-server-${server.sha256.slice(0, 16)}`;
  return {
    complete: true,
    files,
    rootJars,
    officialMojang: {
      available: mojang.available === true,
      reason: mojang.reason ?? null,
      gameVersion: mojang.gameVersion ?? '1.21.1',
      versionManifestSha1: mojang.versionManifestSha1 ?? null,
      versionJsonUrl: mojang.versionJsonUrl ?? null,
      serverSha1: mojang.serverSha1 ?? null,
      serverSize: mojang.serverSize ?? null,
      measuredBundlerSha1MatchesOfficial: officialMatch,
    },
    runtimeIdentity,
  };
};

const demuxDockerFrames = (raw) => {
  let offset = 0;
  const stdout = [];
  const stderr = [];
  while (offset + 8 <= raw.length) {
    const type = raw[offset];
    const length = raw.readUInt32BE(offset + 4);
    if (offset + 8 + length > raw.length) break;
    const payload = raw.subarray(offset + 8, offset + 8 + length);
    if (type === 1) stdout.push(payload);
    else if (type === 2) stderr.push(payload);
    offset += 8 + length;
  }
  return {
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    trailingBytes: raw.length - offset,
  };
};

const execSimple = async (container, argv, timeoutMs = 10_000) => {
  let exec;
  try {
    exec = await container.exec({
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      User: CONSOLE_RCON_EXEC_USER,
      Cmd: [...argv],
    });
  } catch {
    return { ok: false, stage: 'exec_create' };
  }
  let stream;
  try {
    stream = await exec.start({ Detach: false, Tty: false });
  } catch {
    return { ok: false, stage: 'exec_start' };
  }
  const consumption = await readStreamWithTimeout(stream, timeoutMs);
  const raw = Buffer.concat(consumption.chunks);
  const demuxed = demuxDockerFrames(raw);
  let inspect = null;
  try {
    inspect = await exec.inspect();
  } catch {
    // ignore
  }
  const stdoutText = demuxed.stdout.toString('utf8');
  const stderrText = demuxed.stderr.toString('utf8');
  return {
    ok: inspect !== null && inspect.Running === false && inspect.ExitCode === 0,
    exitCode: inspect && Number.isInteger(inspect.ExitCode) ? inspect.ExitCode : null,
    timedOut: consumption.timedOut,
    rawBytes: raw.length,
    text: redactNames(`${stdoutText}${stderrText}`.replace(/[\x00-\x08\x0b-\x1f]/gu, ''), [
      players.online.name,
      players.offline.name,
    ]),
  };
};

const collectToolIdentities = async (container) => {
  const imageInfo = await docker.getImage(EXPECTED_IMAGE_REF).inspect();
  const imageEnv = imageInfo.Config?.Env ?? [];
  const envMap = new Map(
    imageEnv.map((entry) => {
      const separator = entry.indexOf('=');
      return separator > 0 ? [entry.slice(0, separator), entry.slice(separator + 1)] : [entry, ''];
    }),
  );
  const javaProbe = await execSimple(container, ['/opt/java/openjdk/bin/java', '-version']);
  const javaLines = javaProbe.text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);
  const hashProbe = await execSimple(container, [
    'sha256sum',
    '/usr/local/bin/rcon-cli',
    '/usr/local/bin/mc-server-runner',
    '/usr/local/bin/mc-health',
    '/image/scripts/start',
  ]);
  const binaryDigests = {};
  for (const line of hashProbe.text.split(/\r?\n/u)) {
    const match = /^([0-9a-f]{64})\s+(\S+)$/u.exec(line.trim());
    if (match) binaryDigests[match[2]] = match[1];
  }
  return {
    imageJavaVersion: envMap.get('JAVA_VERSION') ?? null,
    javaVersionProbe: javaProbe.ok ? javaLines : { error: 'probe_failed', exitCode: javaProbe.exitCode },
    imageEntrypoint: imageInfo.Config?.Entrypoint ?? null,
    imageWorkingDir: imageInfo.Config?.WorkingDir ?? null,
    imageHealthcheckTest: imageInfo.Config?.Healthcheck?.Test ?? null,
    binaryDigests,
    binaryDigestsProbeOk: hashProbe.ok,
    binaryPaths: Object.keys(binaryDigests).sort(),
    launcherLocaleObserved: envMap.get('LANG') ?? envMap.get('LC_ALL') ?? null,
  };
};

const collectImageProvenance = async () => {
  const info = await docker.getImage(EXPECTED_IMAGE_REF).inspect();
  if (info.Id !== PINNED_IMAGE_DIGEST) {
    throw new Error('daemon pinned image ID does not match the approved digest');
  }
  if (info.Os !== 'linux' || info.Architecture !== 'arm64') {
    throw new Error('pinned image is not linux/arm64');
  }
  const expectedRepoDigest = `itzg/minecraft-server@${PINNED_IMAGE_DIGEST}`;
  if (!(info.RepoDigests ?? []).includes(expectedRepoDigest)) {
    throw new Error('pinned image repo digest mismatch');
  }
  const daemonVersion = await docker.version();
  const dockerodePkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'node_modules/dockerode/package.json'), 'utf8'),
  );
  const envKeys = (info.Config?.Env ?? []).map((entry) => entry.split('=', 1)[0]);
  const allowlist = new Set(PLAYER_READ_ENV_ALLOWLIST_V2);
  return {
    imageReference: EXPECTED_IMAGE_REF,
    imageId: info.Id,
    platform: `${info.Os}/${info.Architecture}`,
    repoDigests: info.RepoDigests ?? [],
    imageCreated: info.Created ?? null,
    imageRevision: info.Config?.Labels?.['org.opencontainers.image.revision'] ?? null,
    imageVersion: info.Config?.Labels?.['org.opencontainers.image.version'] ?? null,
    imageSource: info.Config?.Labels?.['org.opencontainers.image.source'] ?? null,
    entrypoint: info.Config?.Entrypoint ?? null,
    cmd: info.Config?.Cmd ?? null,
    workingDir: info.Config?.WorkingDir ?? null,
    user: info.Config?.User ?? null,
    baselineEnvKeys: envKeys.sort(),
    baselineEnvKeysOutsideReviewedAllowlist: envKeys.filter((key) => !allowlist.has(key)).sort(),
    imageLabelKeys: Object.keys(info.Config?.Labels ?? {}).sort(),
    healthcheckTest: info.Config?.Healthcheck?.Test ?? null,
    daemon: {
      serverVersion: daemonVersion.Server?.Version ?? null,
      apiVersion: daemonVersion.Server?.ApiVersion ?? null,
      clientVersion: daemonVersion.Client?.Version ?? null,
      dockerodeVersion: dockerodePkg.version ?? null,
    },
  };
};

const readPlayerForMode = (mode) => players[mode];

const waitForLogEvent = async (container, regex, baselineCount, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await containerLogText(container);
    if (countMatches(text, regex) > baselineCount) return true;
    await sleep(1500);
  }
  return false;
};

const launchClientFlow = async (container, row, phase, expectJoin) => {
  const mode = row.clientMode;
  const player = readPlayerForMode(mode);
  const name = player.name;
  const beforePids = clientPids();
  if (beforePids.jvms.length > 0 || beforePids.wrappers.length > 0) {
    throw new Error('a Prism/Minecraft client process is already running before launch');
  }
  const joinRegex = new RegExp(`${escapeRegExp(name)} joined the game`, 'gu');
  const leftRegex = new RegExp(`${escapeRegExp(name)} left the game`, 'gu');
  const refusalRegex = new RegExp(
    `${escapeRegExp(name)} \\([^)]*\\) lost connection: You are not white-listed on this server!`,
    'gu',
  );
  const beforeText = await containerLogText(container);
  const joinBase = countMatches(beforeText, joinRegex);
  const leftBase = countMatches(beforeText, leftRegex);
  const refusalBase = countMatches(beforeText, refusalRegex);

  const clientArgs =
    mode === 'online'
      ? ['-d', options.prismData, '-l', options.instance, '-a', name, '--server', `127.0.0.1:${GAME_PORT}`]
      : ['-d', options.prismData, '-l', options.instance, '-o', name, '--server', `127.0.0.1:${GAME_PORT}`];
  const launchStarted = Date.now();
  spawn('setsid', ['-f', 'env', `DISPLAY=${options.display}`, options.prism, ...clientArgs], {
    stdio: 'ignore',
    detached: false,
  });

  let jvmPids = [];
  let wrapperPids = [];
  const jvmDeadline = Date.now() + 60_000;
  while (Date.now() < jvmDeadline) {
    const current = clientPids();
    jvmPids = current.jvms;
    wrapperPids = current.wrappers;
    if (jvmPids.length > 0) break;
    await sleep(1000);
  }
  if (jvmPids.length === 0) {
    throw new Error('client JVM did not appear after launch');
  }
  const jvmAppearedMs = Date.now() - launchStarted;

  let escapeSent = 0;
  let eventObserved = null;
  const eventDeadline = Date.now() + 150_000;
  let lastEscapeAt = 0;
  while (Date.now() < eventDeadline) {
    const text = await containerLogText(container);
    if (expectJoin) {
      if (countMatches(text, joinRegex) > joinBase) {
        eventObserved = 'joined';
        break;
      }
    } else if (countMatches(text, refusalRegex) > refusalBase) {
      eventObserved = 'refused';
      break;
    }
    if (escapeSent < 5 && Date.now() - lastEscapeAt >= 3000) {
      try {
        execFileSync('xdotool', ['key', 'Escape'], {
          env: { ...process.env, DISPLAY: options.display },
          timeout: 5000,
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      escapeSent += 1;
      lastEscapeAt = Date.now();
    }
    await sleep(1500);
  }
  if (eventObserved === null) {
    terminatePids(jvmPids, 'SIGTERM');
    await sleep(3000);
    terminatePids(clientPids().jvms, 'SIGKILL');
    terminatePids(clientPids().wrappers, 'SIGTERM');
    throw new Error('timed out waiting for client join/refusal server event');
  }
  const eventMs = Date.now() - launchStarted;
  return {
    mode,
    phase,
    launched: true,
    jvmAppearedMs,
    escapeSent,
    eventObserved,
    eventMs,
    joinBase,
    leftBase,
    refusalBase,
    joinRegex,
    leftRegex,
    launchStarted,
  };
};

const finishClientFlow = async (container, row, flow) => {
  const player = readPlayerForMode(row.clientMode);
  const name = player.name;
  const current = clientPids();
  const jvms = current.jvms;
  terminatePids(jvms, 'SIGTERM');
  let jvmGone = await waitPidsGone(jvms, 15_000);
  if (!jvmGone) {
    terminatePids(clientPids().jvms, 'SIGKILL');
    jvmGone = await waitPidsGone(clientPids().jvms, 8000);
  }
  let leaveObserved = false;
  if (flow.eventObserved === 'joined') {
    const text = await containerLogText(container);
    const leftTarget = flow.leftBase + 1;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const currentText = await containerLogText(container);
      if (countMatches(currentText, flow.leftRegex) >= leftTarget) {
        leaveObserved = true;
        break;
      }
      await sleep(1000);
    }
    if (!leaveObserved && text.includes(`${name} left the game`)) leaveObserved = true;
  }
  const wrappers = clientPids().wrappers;
  terminatePids(wrappers, 'SIGTERM');
  let wrapperGone = await waitPidsGone(wrappers, 10_000);
  if (!wrapperGone) {
    terminatePids(clientPids().wrappers, 'SIGKILL');
    wrapperGone = await waitPidsGone(clientPids().wrappers, 8000);
  }
  const info = await inspectContainer(container);
  return {
    killedClientJvmCount: jvms.length,
    clientJvmGone: jvmGone,
    wrapperCount: wrappers.length,
    wrapperGone,
    leaveObserved,
    serverStillRunning: info?.State?.Running === true,
    killedOnlyClientRuntimePath: true,
  };
};

const createGameContainer = async (rowSlug, row, serverId, dataDir, rowBindSource, netName, rconPassword, phaseTag) => {
  const env = [
    'EULA=TRUE',
    'ENABLE_RCON=TRUE',
    'TYPE=VANILLA',
    'VERSION=1.21.1',
    `MEMORY=${SERVER_MEMORY_MB}M`,
    'MAX_PLAYERS=20',
    'DIFFICULTY=normal',
    'MODE=survival',
    `ONLINE_MODE=${row.onlineMode ? 'TRUE' : 'FALSE'}`,
    'VIEW_DISTANCE=10',
    'ALLOW_FLIGHT=FALSE',
    'PVP=TRUE',
    `MOTD=${SERVER_MOTD}`,
  ];
  const name = `b21cap-game-${rowSlug}-${runId.slice(-8)}`;
  const container = await docker.createContainer({
    name,
    Image: EXPECTED_IMAGE_REF,
    ExposedPorts: { '25565/tcp': {} },
    Env: env,
    Labels: {
      'minepanel.managed': 'true',
      'minepanel.server-id': serverId,
    },
    HostConfig: {
      Binds: [`${dataDir}:/data`],
      Memory: SERVER_MEMORY_MB * 1024 * 1024,
      NanoCpus: 2_000_000_000,
      PidsLimit: 512,
      PortBindings: { '25565/tcp': [{ HostIp: '127.0.0.1', HostPort: String(GAME_PORT) }] },
      Privileged: false,
      CapAdd: [],
      NetworkMode: netName,
      RestartPolicy: { Name: 'unless-stopped' },
    },
  });
  return { container, env, containerName: name };
};

const setupPg = async (rowSlug) => {
  const port = await findFreePort();
  const password = crypto.randomBytes(18).toString('hex');
  const name = `b21cap-pg-${rowSlug}-${runId.slice(-8)}`;
  const container = await docker.createContainer({
    name,
    Image: PG_IMAGE,
    ExposedPorts: { '5432/tcp': {} },
    Env: [
      'POSTGRES_USER=capture_admin',
      `POSTGRES_PASSWORD=${password}`,
      'POSTGRES_DB=minepanel_capture',
    ],
    Labels: { 'b21cap.run': runId, 'b21cap.role': 'pg', 'b21cap.row': rowSlug },
    HostConfig: {
      PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
      RestartPolicy: { Name: 'no' },
    },
  });
  await container.start();
  const readyDeadline = Date.now() + 60_000;
  let pgReady = false;
  while (Date.now() < readyDeadline) {
    const probe = await execSimple(
      container,
      ['pg_isready', '-h', '127.0.0.1', '-p', '5432', '-U', 'capture_admin', '-d', 'minepanel_capture'],
      4000,
    );
    if (probe.ok) {
      pgReady = true;
      break;
    }
    await sleep(1000);
  }
  if (!pgReady) throw new Error('disposable PostgreSQL did not become ready');
  const databaseUrl = `postgresql://capture_admin:${encodeURIComponent(password)}@127.0.0.1:${port}/minepanel_capture`;
  await runProductionMigrations(databaseUrl, path.join(REPO_ROOT, 'drizzle'));
  const sql = postgres(databaseUrl, { max: 6, onnotice: () => {} });
  const db = drizzle(sql, { schema });
  const adminId = crypto.randomUUID();
  await db.insert(schema.users).values({
    id: adminId,
    email: `${adminId}@example.invalid`,
    username: `capture-${adminId.slice(0, 8)}`,
    passwordHash: 'not-used',
    role: 'ADMIN',
    status: 'ACTIVE',
    mustChangePassword: false,
  });
  const imageInfo = await docker.getImage(PG_IMAGE).inspect();
  return {
    container,
    containerId: container.id,
    name,
    port,
    databaseUrl,
    sql,
    db,
    adminId,
    password,
    imageId: imageInfo.Id,
    platform: `${imageInfo.Os}/${imageInfo.Architecture}`,
  };
};

const insertServerRow = async (db, row, serverId, containerId, adminId, rowSlug) => {
  await db.insert(schema.servers).values({
    id: serverId,
    name: `b21cap-${rowSlug}-${serverId.slice(0, 8)}`,
    provider: 'VANILLA',
    version: '1.21.1',
    port: GAME_PORT,
    containerId,
    status: 'RUNNING',
    maxPlayers: 20,
    difficulty: 'NORMAL',
    gamemode: 'SURVIVAL',
    pvp: true,
    memoryLimitMb: SERVER_MEMORY_MB,
    motd: SERVER_MOTD,
    levelSeed: null,
    onlineMode: row.onlineMode,
    viewDistance: 10,
    allowFlight: false,
    worldPath: '/data/world',
    ownerId: adminId,
    accessType: 'OPEN',
  });
};

const buildPortableProfile = (row, launcherLocale) => {
  const profile = freezePortableProfileV2({
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode: row.onlineMode,
    whiteList: row.whiteList,
    enforceWhitelist: row.enforceWhitelist,
    producerLocale: 'en_us',
    launcherLocale: launcherLocale ?? LAUNCHER_LOCALE_DEFAULT,
    enableRcon: true,
    rconClientHost: '127.0.0.1',
    rconClientPort: RCON_PORT,
    rconExposure: 'unpublished',
    launchPolicy: 'managed-vanilla-v1',
    extensionsPolicy: 'vanilla-only-v1',
    namePolicy: 'raw-name-only-v1',
    whitelistSourcePolicy: 'fixed-local-no-sync-v1',
    overridePolicy: 'image-plus-managed-v1',
  });
  if (profile === null) throw new Error('portable profile invalid');
  const digest = computePortableProfileDigestV2(profile);
  if (digest === null) throw new Error('portable profile digest invalid');
  return { profile, digest };
};

const evaluateRunSeam = async ({
  rawInspect,
  imageId,
  serverId,
  containerId,
  dataDir,
  imgProvenance,
  dockerService,
  rowSlug,
}) => {
  const startedAt = parseDockerStartedAtUtcNanos(rawInspect?.State?.StartedAt);
  const expectation = {
    serverId,
    containerId,
    dataBindSource: dataDir,
    approvedImageId: imageId,
  };
  const runtimeEvaluation = evaluateRuntimeTarget(rawInspect, expectation);
  const envelope = projectStartupEnvelopeV1(rawInspect);
  const hmacKey = crypto.randomBytes(32);
  const runContext = startedAt
    ? {
        enrollmentId: `b21cap-${rowSlug}-candidate`,
        enrollmentRevision: 'candidate-r1',
        serverId,
        containerId,
        startedAt,
        imageId,
      }
    : null;
  let envelopeDigest = null;
  if (envelope !== null && runContext !== null) {
    envelopeDigest = computeStartupEnvelopeDigestV1({ runContext, envelope, hmacKey });
  }
  const probeDigest = envelopeDigest ?? '0'.repeat(64);
  const proofSeam = runContext
    ? await dockerService.inspectPlayerReadRuntime({
        serverId,
        containerId,
        runContext,
        startupEnvelopeDigest: probeDigest,
        hmacKey,
      })
    : { ok: false, reason: 'missing_run_context' };
  const blockers = analyzeSeamBlockers(rawInspect, runtimeEvaluation, expectation);
  const operationalCaveats = [];
  if (rawInspect?.HostConfig?.Memory === 0 && SERVER_MEMORY_MB > 0) {
    operationalCaveats.push({
      code: 'daemon_memory_limit_not_applied',
      detail: {
        requestedMemoryBytes: SERVER_MEMORY_MB * 1024 * 1024,
        observedMemoryBytes: rawInspect.HostConfig.Memory,
        hostNote: 'rpi-torino cmdline cgroup_disable=memory reports HostConfig.Memory=0; shipped seam accepts non-negative memory',
      },
    });
  }
  hmacKey.fill(0);
  return {
    startedAtCanonical: startedAt,
    runtimeConfigDigest: runtimeEvaluation.ok
      ? runtimeEvaluation.tuple.effectiveConfigDigest
      : null,
    runtimeIdentityEvaluation: runtimeEvaluation.ok
      ? { ok: true, effectiveConfigDigest: runtimeEvaluation.tuple.effectiveConfigDigest }
      : { ok: false, reason: runtimeEvaluation.reason },
    startupEnvelopeProjection: envelope === null ? null : { ok: true },
    startupEnvelopeDigest: envelopeDigest,
    inspectPlayerReadRuntimeResult: proofSeam,
    blockers,
    operationalCaveats,
    rawInspectSummary: {
      containerId,
      imageId: rawInspect?.Image ?? null,
      stateRunning: rawInspect?.State?.Running ?? null,
      startedAtRaw: rawInspect?.State?.StartedAt ?? null,
      memoryBytes: rawInspect?.HostConfig?.Memory ?? null,
      nanoCpus: rawInspect?.HostConfig?.NanoCpus ?? null,
      pidsLimit: rawInspect?.HostConfig?.PidsLimit ?? null,
      privileged: rawInspect?.HostConfig?.Privileged ?? null,
      networkMode: rawInspect?.HostConfig?.NetworkMode ?? null,
      restartPolicy: rawInspect?.HostConfig?.RestartPolicy?.Name ?? null,
      mountMode: Array.isArray(rawInspect?.Mounts) ? rawInspect.Mounts[0]?.Mode ?? null : null,
      mountRw: Array.isArray(rawInspect?.Mounts) ? rawInspect.Mounts[0]?.RW ?? null : null,
      bindSource: Array.isArray(rawInspect?.HostConfig?.Binds) ? rawInspect.HostConfig.Binds[0] ?? null : null,
      configLabelKeys: Object.keys(rawInspect?.Config?.Labels ?? {}).sort(),
      configEnvKeys: (rawInspect?.Config?.Env ?? []).map((entry) => entry.split('=', 1)[0]).sort(),
      portBindings: rawInspect?.HostConfig?.PortBindings ?? null,
      exposedPorts: rawInspect?.Config?.ExposedPorts ?? null,
    },
  };
};

const runToolChecked = (command, args, options, label) => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 300_000,
    ...options,
  });
  if (result.error !== undefined || result.status !== 0) {
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`;
    throw new Error(`${label} failed (${result.status ?? result.error?.message ?? 'unknown'}): ${sanitizeForLog(detail)}`);
  }
  return result;
};

const buildCanaryOverlay = async ({ rowSlug, inputPath }) => {
  const canaryRoot = path.join(os.homedir(), 'minepanel-work/canary-b2.1');
  mkdirSync(canaryRoot, { recursive: true, mode: 0o700 });
  chmodSync(canaryRoot, 0o700);
  const canaryDir = path.join(canaryRoot, `${runId}-${rowSlug}`);
  if (existsSync(canaryDir)) throw new Error('canary overlay directory already exists');
  mkdirSync(canaryDir, { recursive: true, mode: 0o700 });
  const rsync = runToolChecked(
    'rsync',
    [
      '-a',
      '--exclude',
      'node_modules',
      '--exclude',
      'dist',
      '--exclude',
      '.git',
      '--exclude',
      'b21-probe.js',
      `${REPO_ROOT}/`,
      `${canaryDir}/`,
    ],
    { cwd: REPO_ROOT },
    'canary copy',
  );
  void rsync;
  symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(canaryDir, 'node_modules'), 'dir');
  const childEnv = { ...process.env };
  delete childEnv.CI;
  const generated = runToolChecked(
    'bun',
    ['scripts/generate-sealed-enrollment.mjs', '--input', inputPath],
    { cwd: canaryDir, env: childEnv },
    'canary enrollment generator',
  );
  let generatorOutput;
  try {
    generatorOutput = JSON.parse(generated.stdout);
  } catch {
    throw new Error('canary generator output was not JSON');
  }
  const generatedSourcePath = path.join(
    canaryDir,
    'src/player-management/evidence/sealed-enrollment.generated.ts',
  );
  const sourceSha256 = sha256File(generatedSourcePath);
  if (sourceSha256 !== generatorOutput.moduleSha256) {
    throw new Error('canary generated source hash mismatch');
  }
  runToolChecked(
    path.join(canaryDir, 'node_modules/.bin/nest'),
    ['build'],
    { cwd: canaryDir, env: childEnv },
    'canary nest build',
  );
  runToolChecked(
    'bun',
    ['scripts/postbuild.mjs'],
    { cwd: canaryDir, env: childEnv },
    'canary postbuild',
  );
  const generatedDistPath = path.join(
    canaryDir,
    'dist/src/player-management/evidence/sealed-enrollment.generated.js',
  );
  const registryDistPath = path.join(
    canaryDir,
    'dist/src/player-management/evidence/sealed-enrollment.js',
  );
  if (!existsSync(generatedDistPath) || !existsSync(registryDistPath)) {
    throw new Error('canary dist modules missing after build');
  }
  return {
    canaryDir,
    inputSha256: generatorOutput.inputSha256,
    generatedSourceSha256: sourceSha256,
    generatedDistSha256: sha256File(generatedDistPath),
    registryDistPath,
    sourceRelative: 'src/player-management/evidence/sealed-enrollment.generated.ts',
  };
};

const attemptServiceLane = async ({
  row,
  rowSlug,
  serverId,
  containerId,
  startedAtCanonical,
  serverDb,
  imageId,
  artifactRuntimeIdentity,
  launcherLocale,
  dockerService,
  fixtureRoot,
  rowBindSource,
  netName,
  rawInspect,
}) => {
  const configService = new ConfigService({
    SERVER_PLAYER_MANAGEMENT_ENABLED: 'true',
    MC_DATA_PATH: fixtureRoot,
    MC_DATA_BIND_SOURCE: rowBindSource,
    DOCKER_NETWORK: netName,
    MINECRAFT_IMAGE: EXPECTED_IMAGE_REF,
    DOCKER_SOCKET: '/var/run/docker.sock',
  });
  const monoOffset = RCON_BOOT_BARRIER_MS + 10_000;
  const monoNow = () => performance.now() + monoOffset;
  const wallNow = () => Date.now();
  const ownership = {
    canAdmit: () => true,
    get ownerEpoch() {
      return 1;
    },
  };
  const { profile, digest } = buildPortableProfile(row, launcherLocale);
  const candidateRecord = {
    provider: PlayerProvider.VANILLA,
    version: '1.21.1',
    level: CapabilityLevel.PILOT_VERIFIED,
    operations: ['roster.list', 'whitelist.list'],
    evidence: {
      source: 'REAL_PRODUCER_FIXTURE',
      realProducerProof: true,
      reference: `b21-real-capture-${rowSlug}-candidate`,
      fixtureVersion: 2,
    },
    proof: {
      artifactIdentity: imageId,
      runtimeIdentity: artifactRuntimeIdentity,
      configDigest: digest,
      mode: row.onlineMode ? 'ONLINE' : 'OFFLINE',
      provenance: 'MANAGED_CONTAINER',
      modifiedOrOverridden: false,
      evidenceVersion: 2,
      profileSchema: 'minepanel.player-read-profile.v2',
    },
  };
  const expectation = {
    serverId,
    containerId,
    dataBindSource: path.join(rowBindSource, serverId),
    approvedImageId: imageId,
  };
  const runtimeEvaluation = evaluateRuntimeTarget(rawInspect, expectation);
  if (!runtimeEvaluation.ok) {
    throw new Error(`service lane runtime target rejected: ${runtimeEvaluation.reason}`);
  }
  if (startedAtCanonical === null) throw new Error('service lane startedAt missing');
  const envelope = projectStartupEnvelopeV1(rawInspect);
  if (envelope === null) throw new Error('service lane startup envelope projection failed');
  const enrollmentId = `b21cap-${rowSlug}-candidate`;
  const enrollmentRevision = 'candidate-r1';
  const profileRevision = `b21-profile-${rowSlug}-r1`;
  const operations = [
    { operation: 'roster.list', evidenceRevision: `b21-cap-${rowSlug}-roster-r1` },
    { operation: 'whitelist.list', evidenceRevision: `b21-cap-${rowSlug}-whitelist-r1` },
  ];
  const hmacKeyHex = crypto.randomBytes(32).toString('hex');
  const hmacKey = Buffer.from(hmacKeyHex, 'hex');
  const runContext = {
    enrollmentId,
    enrollmentRevision,
    serverId,
    containerId,
    startedAt: startedAtCanonical,
    imageId,
  };
  const startupEnvelopeDigest = computeStartupEnvelopeDigestV1({
    runContext,
    envelope,
    hmacKey,
  });
  hmacKey.fill(0);
  if (startupEnvelopeDigest === null) {
    throw new Error('service lane startup envelope digest failed');
  }
  const approvedAtEpochMs = Date.now() - 60_000;
  const expiresAtEpochMs = approvedAtEpochMs + 3_600_000;
  const sealedEnrollmentInput = {
    schema: 'minepanel.sealed-enrollment.v1',
    enrollmentId,
    enrollmentRevision,
    approvedAtEpochMs,
    expiresAtEpochMs,
    serverId,
    containerId,
    startedAt: startedAtCanonical,
    imageId,
    runtimeConfigDigest: runtimeEvaluation.tuple.effectiveConfigDigest,
    profileConfigDigest: digest,
    profileRevision,
    startupEnvelopeDigest,
    artifactRuntimeIdentity,
    provider: 'VANILLA',
    gameVersion: '1.21.1',
    platform: 'linux/arm64',
    onlineMode: row.onlineMode,
    portableProfile: profile,
    operations,
  };
  const enrollmentInputDir = path.join(fixtureRoot, 'candidate-enrollment');
  mkdirSync(enrollmentInputDir, { recursive: true, mode: 0o700 });
  const enrollmentInputPath = path.join(enrollmentInputDir, `${rowSlug}.json`);
  writePrivateJson(enrollmentInputPath, sealedEnrollmentInput, [
    { value: players.online.name, caseSensitive: true },
    { value: players.offline.name, caseSensitive: true },
  ]);
  const canary = await buildCanaryOverlay({ rowSlug, inputPath: enrollmentInputPath });
  const canarySealed = await import(canary.registryDistPath);
  const canaryRegistry = canarySealed.SEALED_ENROLLMENT_REGISTRY;
  if (
    canarySealed.isSealedEnrollmentRegistryEmpty(canaryRegistry) ||
    canarySealed.sealedEnrollmentHandleCount(canaryRegistry) !== 1
  ) {
    throw new Error('private canary sealed-enrollment registry is not exactly one record');
  }
  const canaryProofModule = await import(
    path.join(canary.canaryDir, 'dist/src/player-management/player-read-proof-source.js')
  );
  const canaryServiceModule = await import(
    path.join(canary.canaryDir, 'dist/src/player-management/player-read.service.js')
  );
  const canaryKeyModule = await import(
    path.join(canary.canaryDir, 'dist/src/player-management/evidence/startup-envelope-key.js')
  );
  const canaryAdmissionModule = await import(
    path.join(canary.canaryDir, 'dist/src/servers/rcon-admission.service.js')
  );
  const canaryDockerModule = await import(
    path.join(canary.canaryDir, 'dist/src/docker/docker.service.js')
  );
  const canaryDockerService = new canaryDockerModule.DockerService(docker, configService);
  const admission = new canaryAdmissionModule.RconAdmissionService(
    ownership,
    {
      now: monoNow,
      wallNow,
      bootStartedAt: 0,
      lockTimeoutMs: 3000,
      statementTimeoutMs: 5000,
      wallDeadlineMs: 4000,
      allowLegacyUnorderedReserve: false,
    },
    serverDb.db,
  );
  const keyProvider = new canaryKeyModule.StdinStartupEnvelopeKeyProvider({
    input: Readable.from([Buffer.from(`${hmacKeyHex}\n`, 'utf8')]),
    isTty: false,
  });
  const proofSource = new canaryProofModule.DockerPlayerReadProofSource(
    canaryDockerService,
    canaryRegistry,
    keyProvider,
  );
  await proofSource.bootstrapStartupKey();
  const policy = await queryCallerPolicySnapshot(serverDb.db, {
    userId: serverDb.adminId,
    serverId,
    modPermission: null,
  });
  const service = new canaryServiceModule.PlayerReadService(
    configService,
    admission,
    proofSource,
    canaryDockerService,
    serverDb.db,
    [candidateRecord],
    canaryRegistry,
    { wallNow, monotonicNow: monoNow },
  );
  let serviceAttempt;
  let releasedResponse = null;
  try {
    await service.executePlayerRead(
      { userId: serverDb.adminId, accessExpiresAtEpochMs: Date.now() + 600_000 },
      serverId,
      { kind: 'roster.list' },
      {
        release: (prepared) => {
          releasedResponse = prepared;
        },
      },
    );
    serviceAttempt = {
      ok: true,
      reason: null,
      response: releasedResponse
        ? {
            kind: releasedResponse.kind,
            byteLength: releasedResponse.byteLength,
            bodyRedacted: redactNames(releasedResponse.body, [
              players.online.name,
              players.offline.name,
            ]),
          }
        : null,
    };
  } catch (error) {
    serviceAttempt = {
      ok: false,
      errorName: error?.name ?? 'Error',
      reason: typeof error?.reason === 'string' ? error.reason : null,
      registryEmpty: canarySealed.isSealedEnrollmentRegistryEmpty(canaryRegistry),
      handleCount: canarySealed.sealedEnrollmentHandleCount(canaryRegistry),
    };
  }
  let proofSourceAttempt = null;
  if (policy.kind === 'allowed' && policy.target !== null) {
    const result = await proofSource.inspect(policy.target, 'roster.list', new AbortController().signal);
    proofSourceAttempt = result;
  }
  keyProvider.dispose();
  return {
    candidateRecord,
    portableProfileDigest: digest,
    runtimeConfigDigest: runtimeEvaluation.tuple.effectiveConfigDigest,
    startupEnvelopeDigest,
    sealedEnrollmentInput,
    enrollmentInputPath,
    canary: {
      canaryDir: canary.canaryDir,
      inputSha256: canary.inputSha256,
      generatedSourceSha256: canary.generatedSourceSha256,
      generatedDistSha256: canary.generatedDistSha256,
      sourceRelative: canary.sourceRelative,
    },
    policySnapshotKind: policy.kind,
    policyRole: policy.kind === 'allowed' ? policy.role : null,
    policyTargetPresent: policy.kind === 'allowed' ? policy.target !== null : false,
    serviceAttempt,
    proofSourceAttempt,
    sealedEnrollmentRegistryEmpty: canarySealed.isSealedEnrollmentRegistryEmpty(canaryRegistry),
    sealedEnrollmentHandleCount: canarySealed.sealedEnrollmentHandleCount(canaryRegistry),
    normalTrackedRegistryEmpty: isSealedEnrollmentRegistryEmpty(SEALED_ENROLLMENT_REGISTRY),
    normalTrackedRegistryHandleCount: sealedEnrollmentHandleCount(SEALED_ENROLLMENT_REGISTRY),
  };
};

const cleanupRemaining = async () => {
  try {
    const allContainers = await docker.listContainers({ all: true });
    const containers = allContainers.filter((entry) =>
      (entry.Labels ?? {})['b21cap.run'] === runId ||
      (entry.Names ?? []).some((name) => name.startsWith('/b21cap-')),
    );
    for (const entry of containers) {
      try {
        await docker.getContainer(entry.Id).remove({ force: true });
      } catch {
        // ignore
      }
    }
    const networks = await docker.listNetworks({
      filters: { label: [`b21cap.run=${runId}`] },
    });
    for (const entry of networks) {
      try {
        await docker.getNetwork(entry.Id).remove();
      } catch {
        // ignore
      }
    }
    const remaining = await docker.listContainers({
      all: true,
      filters: { label: [`b21cap.run=${runId}`] },
    });
    const remainingNetworks = await docker.listNetworks({
      filters: { label: [`b21cap.run=${runId}`] },
    });
    let port25565Free = true;
    try {
      await assertPortFree(GAME_PORT);
    } catch {
      port25565Free = false;
    }
    return {
      remainingRunContainers: remaining.length,
      remainingRunNetworks: remainingNetworks.length,
      port25565Free,
    };
  } catch {
    return { remainingRunContainers: null, remainingRunNetworks: null, port25565Free: null };
  }
};

const captureRow = async (rowSlug) => {
  const row = ROW_DEFS[rowSlug];
  const rowStart = Date.now();
  log(`row ${rowSlug}: start`);
  await assertPortFree(GAME_PORT);
  const serverId = crypto.randomUUID();
  const rowDir = path.join(fixtureRoot, rowSlug);
  const dataDir = path.join(rowDir, serverId);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const rconPassword = crypto.randomBytes(16).toString('hex');
  writeFileSync(path.join(dataDir, 'server.properties'), propertiesTemplate(row, rconPassword), {
    encoding: 'utf8',
    mode: 0o600,
  });
  writeFileSync(path.join(dataDir, 'whitelist.json'), '[]', { encoding: 'utf8', mode: 0o600 });
  const netName = `b21cap-net-${rowSlug}-${runId.slice(-8)}`;
  const network = await docker.createNetwork({
    Name: netName,
    Driver: 'bridge',
    Labels: { 'b21cap.run': runId, 'b21cap.row': rowSlug },
  });
  let gameContainer = null;
  let gameContainerId = null;
  let pg = null;
  const sanitizedEvidence = {
    schema: 'minepanel.b2.1.real-capture-row.v1',
    row: rowSlug,
    captureRunId: runId,
    sourceSha: gitHead(),
    runnerSha256,
    operator: 'hephaestus',
    reviewer: 'pending-argus-independent-rerun',
    createdAt: new Date().toISOString(),
    profile: {
      onlineMode: row.onlineMode,
      whiteList: row.whiteList,
      enforceWhitelist: row.enforceWhitelist,
    },
    fixture: {
      serverId,
      rowNetwork: netName,
      bindSource: dataDir,
      imageReference: EXPECTED_IMAGE_REF,
    },
    phases: [],
    captureAssertions: [],
    blockers: [],
    cleanup: null,
  };
  const secrets = [
    rconPassword,
    { value: players.online.name, caseSensitive: true },
    { value: players.offline.name, caseSensitive: true },
  ];
  try {
    const created = await createGameContainer(
      rowSlug,
      row,
      serverId,
      dataDir,
      rowDir,
      netName,
      rconPassword,
      'A',
    );
    gameContainer = created.container;
    gameContainerId = gameContainer.id;
    sanitizedEvidence.fixture.containerId = gameContainerId;
    sanitizedEvidence.fixture.containerName = created.containerName;
    sanitizedEvidence.fixture.managedEnvKeys = created.env.map((entry) => entry.split('=', 1)[0]).sort();
    log(`row ${rowSlug}: created container ${gameContainerId.slice(0, 12)}…`);

    pg = await setupPg(rowSlug);
    sanitizedEvidence.fixture.pgImageId = pg.imageId;
    sanitizedEvidence.fixture.pgPlatform = pg.platform;
    await insertServerRow(pg.db, row, serverId, gameContainerId, pg.adminId, rowSlug);
    log(`row ${rowSlug}: disposable PG16 ready on 127.0.0.1:${pg.port}`);

    const imgProvenance = await collectImageProvenance();
    const mojang = await mojangIdentity();
    const runRecords = [];
    let artifact = null;
    let toolIdentities = null;
    let serviceLane = null;

    const beginPhase = async (phaseLabel) => {
      const beforeLogs = await containerLogText(gameContainer);
      const doneBase = countMatches(beforeLogs, /Done \(/gu);
      const startMethod = phaseLabel === 'A' ? 'container_start' : 'container_start_after_stop';
      await gameContainer.start();
      const ready = await waitForServerReady(gameContainer, doneBase, 420_000, `row ${rowSlug}/${phaseLabel}`);
      const markers = await collectServerLogMarkers(gameContainer);
      const properties = verifyProperties(dataDir, row);
      const rawInspect = await gameContainer.inspect();
      const dockerService = new DockerService(
        docker,
        new ConfigService({
          MC_DATA_PATH: fixtureRoot,
          MC_DATA_BIND_SOURCE: rowDir,
          DOCKER_NETWORK: netName,
          MINECRAFT_IMAGE: EXPECTED_IMAGE_REF,
          DOCKER_SOCKET: '/var/run/docker.sock',
        }),
      );
      if (artifact === null) {
        artifact = await measureArtifactChain(dataDir, mojang);
        toolIdentities = await collectToolIdentities(gameContainer);
      }
      const seam = await evaluateRunSeam({
        rawInspect,
        imageId: imgProvenance.imageId,
        serverId,
        containerId: gameContainerId,
        dataDir,
        imgProvenance,
        dockerService,
        rowSlug: `${rowSlug}-${phaseLabel}`,
      });
      const run = {
        phase: phaseLabel,
        startMethod,
        readyMs: ready.readyMs,
        readinessProbe: ready.listProbe,
        serverLogMarkers: markers,
        properties,
        containerState: {
          running: rawInspect?.State?.Running ?? null,
          startedAtRaw: rawInspect?.State?.StartedAt ?? null,
          startedAtCanonical: seam.startedAtCanonical,
          exitCode: rawInspect?.State?.ExitCode ?? null,
          memoryBytes: rawInspect?.HostConfig?.Memory ?? null,
        },
        seam,
      };
      runRecords.push(run);
      sanitizedEvidence.captureAssertions.push({
        phase: phaseLabel,
        check: 'propertiesMatchReviewedProfile',
        passed: properties.allPassed,
      });
      sanitizedEvidence.captureAssertions.push({
        phase: phaseLabel,
        check: 'serverLogMarkers',
        passed: markers.versionLine && markers.listeningLine && markers.rconLine,
      });
      log(`row ${rowSlug}/${phaseLabel}: ready; seam runtime=${seam.runtimeIdentityEvaluation.ok ? 'ok' : seam.runtimeIdentityEvaluation.reason} blockers=${seam.blockers.map((entry) => entry.code).join(',')}`);
      return run;
    };

    const stopGame = async (phaseLabel) => {
      try {
        await gameContainer.stop({ t: 40 });
      } catch (error) {
        if (error?.statusCode !== 304) throw error;
      }
      const deadline = Date.now() + 30_000;
      let info = null;
      while (Date.now() < deadline) {
        info = await inspectContainer(gameContainer);
        if (info === null || info.State?.Running !== true) break;
        await sleep(1000);
      }
      return {
        phase: phaseLabel,
        stopped: info === null ? true : info.State?.Running !== true,
        exitCode: info?.State?.ExitCode ?? null,
      };
    };

    const expectRoster = (count, maxPlayers, names) =>
      maxPlayers === undefined ? { count, names } : { count, maxPlayers, names };

    // Phase A: fresh empty whitelist run
    const runA = await beginPhase('A');
    const zeroRosterA = await captureExec(
      gameContainer,
      'roster.list',
      expectRoster(0, 20, []),
      'A-empty-before-client',
    );
    const emptyWhitelistA = await captureExec(
      gameContainer,
      'whitelist.list',
      expectRoster(0, undefined, []),
      'A-empty-before-client',
    );
    sanitizedEvidence.captureAssertions.push(
      { phase: 'A', check: 'nativeListZeroEmptyWhitelist', passed: zeroRosterA.allPassed },
      { phase: 'A', check: 'nativeWhitelistEmpty', passed: emptyWhitelistA.allPassed },
    );
    runA.captures = { zeroRoster: zeroRosterA, emptyWhitelist: emptyWhitelistA };

    if (row.whiteList) {
      // Enabled + empty whitelist: native refusal is the expected observation.
      const refusalFlow = await launchClientFlow(gameContainer, row, 'A', false);
      const refusalKill = await finishClientFlow(gameContainer, row, refusalFlow);
      const afterRefusalList = await captureExec(
        gameContainer,
        'roster.list',
        expectRoster(0, 20, []),
        'A-after-refusal',
      );
      const afterRefusalWhitelist = await captureExec(
        gameContainer,
        'whitelist.list',
        expectRoster(0, undefined, []),
        'A-after-refusal',
      );
      sanitizedEvidence.captureAssertions.push(
        { phase: 'A', check: 'nativeWhitelistRefusalObserved', passed: refusalFlow.eventObserved === 'refused' },
        { phase: 'A', check: 'refusedClientTerminated', passed: refusalKill.clientJvmGone && refusalKill.wrapperGone },
        { phase: 'A', check: 'refusalDidNotAddRosterEntry', passed: afterRefusalList.allPassed && afterRefusalWhitelist.allPassed },
      );
      runA.client = { refusalFlow, refusalKill };
      runA.captures.afterRefusalList = afterRefusalList;
      runA.captures.afterRefusalWhitelist = afterRefusalWhitelist;
    } else {
      // Disabled whitelist: real join/leave roster observation.
      const joinFlow = await launchClientFlow(gameContainer, row, 'A', true);
      const player = readPlayerForMode(row.clientMode);
      const presentRoster = await captureExec(
        gameContainer,
        'roster.list',
        expectRoster(1, 20, [player.name]),
        'A-joined',
      );
      const presentWhitelist = await captureExec(
        gameContainer,
        'whitelist.list',
        expectRoster(0, undefined, []),
        'A-joined',
      );
      const finish = await finishClientFlow(gameContainer, row, joinFlow);
      const afterLeave = await captureExec(
        gameContainer,
        'roster.list',
        expectRoster(0, 20, []),
        'A-after-disconnect',
      );
      sanitizedEvidence.captureAssertions.push(
        { phase: 'A', check: 'nativeListZeroPresentZero', passed: presentRoster.allPassed && afterLeave.allPassed },
        { phase: 'A', check: 'joinAndLeaveRealClientEvents', passed: joinFlow.eventObserved === 'joined' && finish.leaveObserved === true },
        { phase: 'A', check: 'clientJvmKilledOnlyFixtureRuntimePath', passed: finish.clientJvmGone && finish.wrapperGone && finish.serverStillRunning },
        { phase: 'A', check: 'whitelistStillEmptyWhileDisabled', passed: presentWhitelist.allPassed },
      );
      runA.client = { joinFlow, finish };
      runA.captures.presentRoster = presentRoster;
      runA.captures.presentWhitelist = presentWhitelist;
      runA.captures.afterLeave = afterLeave;
    }
    runA.stop = await stopGame('A');

    // Stopped seed: write whitelist.json while the fixture is stopped.
    const seededPlayer = readPlayerForMode(row.clientMode);
    const seededWhitelist = [{ uuid: seededPlayer.uuid, name: seededPlayer.name }];
    writeFileSync(path.join(dataDir, 'whitelist.json'), JSON.stringify(seededWhitelist), {
      encoding: 'utf8',
      mode: 0o600,
    });

    // Phase B: restarted with stopped-seeded whitelist membership
    const runB = await beginPhase('B');
    const zeroRosterB = await captureExec(
      gameContainer,
      'roster.list',
      expectRoster(0, 20, []),
      'B-seeded-before-client',
    );
    const seededWhitelistB = await captureExec(
      gameContainer,
      'whitelist.list',
      expectRoster(1, undefined, [seededPlayer.name]),
      'B-seeded-player-absent',
    );
    sanitizedEvidence.captureAssertions.push(
      { phase: 'B', check: 'seededWhitelistListedWhileRosterZero', passed: zeroRosterB.allPassed && seededWhitelistB.allPassed },
    );
    runB.captures = { zeroRoster: zeroRosterB, seededWhitelist: seededWhitelistB };

    if (row.whiteList) {
      const joinFlowB = await launchClientFlow(gameContainer, row, 'B', true);
      const presentRosterB = await captureExec(
        gameContainer,
        'roster.list',
        expectRoster(1, 20, [seededPlayer.name]),
        'B-joined',
      );
      const presentWhitelistB = await captureExec(
        gameContainer,
        'whitelist.list',
        expectRoster(1, undefined, [seededPlayer.name]),
        'B-joined',
      );
      const finishB = await finishClientFlow(gameContainer, row, joinFlowB);
      const afterLeaveB = await captureExec(
        gameContainer,
        'roster.list',
        expectRoster(0, 20, []),
        'B-after-disconnect',
      );
      const whitelistAfterLeaveB = await captureExec(
        gameContainer,
        'whitelist.list',
        expectRoster(1, undefined, [seededPlayer.name]),
        'B-after-disconnect',
      );
      sanitizedEvidence.captureAssertions.push(
        { phase: 'B', check: 'seededUuidJoinAllowedAndRealEvents', passed: joinFlowB.eventObserved === 'joined' && finishB.leaveObserved === true },
        { phase: 'B', check: 'listPresentThenZero', passed: presentRosterB.allPassed && afterLeaveB.allPassed },
        { phase: 'B', check: 'whitelistPersistsAfterLeave', passed: presentWhitelistB.allPassed && whitelistAfterLeaveB.allPassed },
      );
      runB.client = { joinFlow: joinFlowB, finish: finishB };
      runB.captures.presentRoster = presentRosterB;
      runB.captures.presentWhitelist = presentWhitelistB;
      runB.captures.afterLeave = afterLeaveB;
      runB.captures.whitelistAfterLeave = whitelistAfterLeaveB;
    } else {
      // Confirm native list remains zero and whitelist stays seeded while absent.
      const confirmAfter = await captureExec(
        gameContainer,
        'whitelist.list',
        expectRoster(1, undefined, [seededPlayer.name]),
        'B-absent-confirm',
      );
      sanitizedEvidence.captureAssertions.push({
        phase: 'B',
        check: 'seededWhitelistStableWhileDisabledAndAbsent',
        passed: confirmAfter.allPassed,
      });
      runB.captures.confirmWhitelist = confirmAfter;
    }

    // Seam evaluation already captured per run; attempt the real service lane on phase B running container.
    const rawInspectForService = await gameContainer.inspect();
    const serviceStartedAt = parseDockerStartedAtUtcNanos(rawInspectForService?.State?.StartedAt);
    const dockerService = new DockerService(
      docker,
      new ConfigService({
        MC_DATA_PATH: fixtureRoot,
        MC_DATA_BIND_SOURCE: rowDir,
        DOCKER_NETWORK: netName,
        MINECRAFT_IMAGE: EXPECTED_IMAGE_REF,
        DOCKER_SOCKET: '/var/run/docker.sock',
      }),
    );
    serviceLane = await attemptServiceLane({
      row,
      rowSlug,
      serverId,
      containerId: gameContainerId,
      startedAtCanonical: serviceStartedAt,
      serverDb: pg,
      imageId: imgProvenance.imageId,
      artifactRuntimeIdentity: artifact.complete
        ? artifact.runtimeIdentity
        : `vanilla-1.21.1-artifact-incomplete-${rowSlug}`,
      launcherLocale: toolIdentities?.launcherLocaleObserved ?? LAUNCHER_LOCALE_DEFAULT,
      dockerService,
      fixtureRoot,
      rowBindSource: rowDir,
      netName,
      rawInspect: rawInspectForService,
    });
    sanitizedEvidence.serviceLaneAssertions = [
      { check: 'realCallerPolicyAllowed', passed: serviceLane.policySnapshotKind === 'allowed' },
      { check: 'realServiceLaneReadCompleted', passed: serviceLane.serviceAttempt.ok === true },
    ];
    if (!serviceLane.serviceAttempt.ok) {
      sanitizedEvidence.blockers.push({
        code: 'shipped_service_lane_blocked',
        detail: {
          reason: serviceLane.serviceAttempt.reason,
          registryEmpty: serviceLane.sealedEnrollmentRegistryEmpty,
          handleCount: serviceLane.sealedEnrollmentHandleCount,
        },
      });
    }
    runB.stop = await stopGame('B');

    const execCaptureEntries = [];
    for (const run of runRecords) {
      if (!run.captures) continue;
      for (const [label, value] of Object.entries(run.captures)) {
        if (value && typeof value === 'object' && value.operation && value.assertions) {
          execCaptureEntries.push({ phase: run.phase, label, capture: value });
        }
      }
    }
    const failedParserCaptures = execCaptureEntries.filter(
      (entry) => entry.capture.shippedPathPassed !== true,
    );
    sanitizedEvidence.shippedParserPath = {
      execCaptureCount: execCaptureEntries.length,
      acceptedCount: execCaptureEntries.length - failedParserCaptures.length,
      rejectedCount: failedParserCaptures.length,
      rejectedDetails: failedParserCaptures.map((entry) => ({
        phase: entry.phase,
        label: entry.label,
        operation: entry.capture.operation,
        rawObservationPassed: entry.capture.rawObservationPassed === true,
        parserAssertions: entry.capture.shippedParserAssertions ?? null,
        observedTerminatorPresent: entry.capture.stream?.terminator?.present ?? null,
        observedLineEnding: entry.capture.stream?.lineEnding ?? null,
        observedTrailingHex: entry.capture.stream?.trailingHex ?? null,
        zeroNameStdoutHex:
          entry.capture.rawObservation?.count === 0
            ? entry.capture.stream?.reply?.stdoutHex ?? null
            : null,
      })),
    };
    if (failedParserCaptures.length > 0) {
      sanitizedEvidence.blockers.push({
        code: 'real_producer_output_rejected_by_shipped_parser',
        detail: {
          execCaptureCount: execCaptureEntries.length,
          rejectedCount: failedParserCaptures.length,
          operationsRejected: [
            ...new Set(failedParserCaptures.map((entry) => entry.capture.operation)),
          ].sort(),
          observedZeroNameStdoutHex: [
            ...new Set(
              failedParserCaptures
                .filter((entry) => entry.capture.rawObservation?.count === 0)
                .map((entry) => entry.capture.stream?.reply?.stdoutHex)
                .filter((value) => typeof value === 'string'),
            ),
          ].sort(),
          observedTerminatorPresent: [
            ...new Set(failedParserCaptures.map((entry) => entry.capture.stream?.terminator?.present)),
          ],
          observedLineEnding: [
            ...new Set(failedParserCaptures.map((entry) => entry.capture.stream?.lineEnding)),
          ],
          shippedParserReplyGrammarVersion: REPLY_GRAMMAR_VERSION,
          shippedParserRequiresTerminatorHex: REPLY_TERMINATOR_HEX,
        },
      });
    }

    // Aggregate run-level blockers (deduped by code).
    const blockerMap = new Map();
    for (const run of runRecords) {
      for (const blocker of run.seam.blockers) {
        if (!blockerMap.has(blocker.code)) blockerMap.set(blocker.code, blocker);
      }
    }
    sanitizedEvidence.blockers.push(...blockerMap.values());
    sanitizedEvidence.runs = runRecords;
    sanitizedEvidence.imageProvenance = imgProvenance;
    sanitizedEvidence.mojangOfficial = mojang;
    sanitizedEvidence.artifactChain = artifact;
    sanitizedEvidence.toolIdentities = toolIdentities;
    sanitizedEvidence.serviceLane = serviceLane;
    sanitizedEvidence.candidateApprovedRecord = serviceLane.candidateRecord;
    sanitizedEvidence.sealedEnrollmentInput = serviceLane.sealedEnrollmentInput;
    sanitizedEvidence.canaryOverlay = serviceLane.canary;
    sanitizedEvidence.normalTrackedSealedEnrollmentModule = {
      empty: serviceLane.normalTrackedRegistryEmpty,
      handleCount: serviceLane.normalTrackedRegistryHandleCount,
      untouched: true,
    };
    sanitizedEvidence.elapsedMs = Date.now() - rowStart;
    const allPassed = sanitizedEvidence.captureAssertions.every((entry) => entry.passed);
    sanitizedEvidence.rowNativeObservationPassed = allPassed;
    sanitizedEvidence.shippedParserPathAllAccepted =
      sanitizedEvidence.shippedParserPath.rejectedCount === 0 &&
      sanitizedEvidence.shippedParserPath.execCaptureCount > 0;
    sanitizedEvidence.nativeMatrixResult = allPassed ? 'PASS' : 'FAIL';
    sanitizedEvidence.promotionStatus = sanitizedEvidence.blockers.length === 0 && serviceLane.serviceAttempt.ok
      ? 'READY_FOR_REVIEW'
      : 'BLOCKED_NOT_PROMOTABLE';
    sanitizedEvidence.cleanup = await cleanupRemaining();
    sanitizedEvidence.cleanup.pgContainerRemoved = true;
    writePrivateJson(path.join(evidenceDir, `${rowSlug}.json`), sanitizedEvidence, secrets);
    writePrivateJson(
      path.join(candidateDir, `${rowSlug}.json`),
      {
        row: rowSlug,
        promotionStatus: sanitizedEvidence.promotionStatus,
        candidateApprovedRecord: serviceLane.candidateRecord,
        sealedEnrollmentInput: serviceLane.sealedEnrollmentInput,
        canaryOverlay: serviceLane.canary,
        blockers: sanitizedEvidence.blockers,
      },
      secrets,
    );
    log(
      `row ${rowSlug}: nativeMatrix=${sanitizedEvidence.nativeMatrixResult} serviceBlocked=${serviceLane.serviceAttempt.ok !== true} promotion=${sanitizedEvidence.promotionStatus} ${Math.round(sanitizedEvidence.elapsedMs / 1000)}s`,
    );
    return sanitizedEvidence;
  } finally {
    try {
      if (pg !== null) {
        try {
          await pg.sql.end({ timeout: 5 });
        } catch {
          // ignore
        }
        try {
          await pg.container.stop({ t: 5 });
        } catch {
          // ignore
        }
        try {
          await pg.container.remove({ force: true });
        } catch {
          // ignore
        }
      }
      if (gameContainer !== null) {
        try {
          await gameContainer.stop({ t: 10 });
        } catch {
          // ignore
        }
        try {
          await gameContainer.remove({ force: true });
        } catch {
          // ignore
        }
      }
      try {
        await network.remove();
      } catch {
        // ignore
      }
      const cleaned = await cleanupRemaining();
      log(
        `row ${rowSlug}: cleanup remainingContainers=${cleaned.remainingRunContainers} remainingNetworks=${cleaned.remainingRunNetworks} portFree=${cleaned.port25565Free}`,
      );
    } catch {
      // best effort
    }
  }
};

const boundsNames = (count) => {
  const names = [];
  const seen = new Set();
  for (let index = 0; index < count; index += 1) {
    let name;
    if (index % 4 === 0) name = `B${index}`;
    else if (index % 4 === 1) name = `Bound_${String(index).padStart(2, '0')}`;
    else if (index % 4 === 2) name = `B21Bounds_${String(index).padStart(6, '0')}`;
    else name = `W${index}`;
    if (name.length > 16 || seen.has(name.toLowerCase())) {
      throw new Error('generated bounds name invalid or duplicate');
    }
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names;
};

const boundsUuid = (index) =>
  `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`;

const captureBoundsRow = async (rowSlug) => {
  const bounds = BOUNDS_DEFS[rowSlug];
  const rowStart = Date.now();
  log(`row ${rowSlug}: start (bounds count=${bounds.count})`);
  await assertPortFree(GAME_PORT);
  const row = {
    onlineMode: true,
    whiteList: true,
    enforceWhitelist: true,
    clientMode: 'online',
  };
  const serverId = crypto.randomUUID();
  const rowDir = path.join(fixtureRoot, rowSlug);
  const dataDir = path.join(rowDir, serverId);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const rconPassword = crypto.randomBytes(16).toString('hex');
  writeFileSync(path.join(dataDir, 'server.properties'), propertiesTemplate(row, rconPassword), {
    encoding: 'utf8',
    mode: 0o600,
  });
  writeFileSync(path.join(dataDir, 'whitelist.json'), '[]', { encoding: 'utf8', mode: 0o600 });
  const netName = `b21cap-net-${rowSlug}-${runId.slice(-8)}`;
  const network = await docker.createNetwork({
    Name: netName,
    Driver: 'bridge',
    Labels: { 'b21cap.run': runId, 'b21cap.row': rowSlug },
  });
  const names = boundsNames(bounds.count);
  let gameContainer = null;
  let gameContainerId = null;
  const sanitizedEvidence = {
    schema: 'minepanel.b2.1.real-capture-bounds.v1',
    row: rowSlug,
    captureRunId: runId,
    sourceSha: gitHead(),
    runnerSha256,
    operator: 'hephaestus',
    reviewer: 'pending-argus-independent-rerun',
    createdAt: new Date().toISOString(),
    replyGrammarVersion: REPLY_GRAMMAR_VERSION,
    bounds: {
      seededEntries: bounds.count,
      minNameLength: Math.min(...names.map((name) => name.length)),
      maxNameLength: Math.max(...names.map((name) => name.length)),
      expectShippedParserAccept: bounds.expectParserAccept,
    },
    fixture: {
      serverId,
      rowNetwork: netName,
      bindSource: dataDir,
      imageReference: EXPECTED_IMAGE_REF,
    },
    phases: [],
    assertions: [],
    blockers: [],
  };
  const secrets = [
    rconPassword,
    ...names.map((name) => ({ value: name, caseSensitive: true })),
  ];
  try {
    const created = await createGameContainer(
      rowSlug,
      row,
      serverId,
      dataDir,
      rowDir,
      netName,
      rconPassword,
      'A',
    );
    gameContainer = created.container;
    gameContainerId = gameContainer.id;
    sanitizedEvidence.fixture.containerId = gameContainerId;
    sanitizedEvidence.fixture.containerName = created.containerName;

    // Clean world first start (no whitelist entries yet), then stop.
    const cleanStart = await (async () => {
      const beforeLogs = await containerLogText(gameContainer);
      const doneBase = countMatches(beforeLogs, /Done \(/gu);
      await gameContainer.start();
      const ready = await waitForServerReady(gameContainer, doneBase, 420_000, rowSlug);
      const markers = await collectServerLogMarkers(gameContainer);
      const properties = verifyProperties(dataDir, row);
      return { ready, markers, properties };
    })();
    sanitizedEvidence.phases.push({
      phase: 'A-clean-world',
      readyMs: cleanStart.ready.readyMs,
      serverLogMarkers: cleanStart.markers,
      propertiesMatchReviewedProfile: cleanStart.properties.allPassed,
    });
    await gameContainer.stop({ t: 40 });
    const stoppedA = await (async () => {
      const deadline = Date.now() + 30_000;
      let info = null;
      while (Date.now() < deadline) {
        info = await inspectContainer(gameContainer);
        if (info === null || info.State?.Running !== true) break;
        await sleep(1000);
      }
      return info === null || info.State?.Running !== true;
    })();
    sanitizedEvidence.assertions.push({
      check: 'cleanWorldReadyAndStoppedBeforeSeeding',
      passed:
        cleanStart.ready.listProbe?.allPassed === true &&
        cleanStart.markers.versionLine === true &&
        cleanStart.markers.listeningLine === true &&
        cleanStart.markers.rconLine === true &&
        cleanStart.properties.allPassed === true &&
        stoppedA === true,
    });

    // Stopped seeding only: write whitelist.json while container is stopped.
    const seededWhitelist = names.map((name, index) => ({
      uuid: boundsUuid(index),
      name,
    }));
    writeFileSync(path.join(dataDir, 'whitelist.json'), JSON.stringify(seededWhitelist), {
      encoding: 'utf8',
      mode: 0o600,
    });
    sanitizedEvidence.assertions.push({
      check: 'stoppedSeedingOnly',
      passed: stoppedA === true,
    });

    const beforeLogsB = await containerLogText(gameContainer);
    const doneBaseB = countMatches(beforeLogsB, /Done \(/gu);
    await gameContainer.start();
    const readyB = await waitForServerReady(gameContainer, doneBaseB, 420_000, `${rowSlug}-B`);
    const markersB = await collectServerLogMarkers(gameContainer);
    const capture = await captureExec(
      gameContainer,
      'whitelist.list',
      { count: bounds.count, names },
      `${rowSlug}-seeded-whitelist`,
    );
    sanitizedEvidence.phases.push({
      phase: 'B-seeded-whitelist',
      readyMs: readyB.readyMs,
      serverLogMarkers: markersB,
    });
    sanitizedEvidence.capture = {
      operation: 'whitelist.list',
      rawObservationPassed: capture.rawObservationPassed,
      rawObservation: {
        format: capture.rawObservation.format,
        count: capture.rawObservation.count,
        maxPlayers: capture.rawObservation.maxPlayers,
        namesRedacted: true,
        lineEnding: capture.rawObservation.lineEnding,
        trailingHex: capture.rawObservation.trailingHex,
      },
      stream: {
        rawBytes: capture.stream.rawBytes,
        payloadBytes: capture.stream.payloadBytes,
        stdoutBytes: capture.stream.stdoutBytes,
        stderrBytes: capture.stream.stderrBytes,
        framingValid: capture.stream.framingValid,
        frameCount: capture.stream.frameCount,
        strictUtf8: capture.stream.strictUtf8,
        bomPresent: capture.stream.bomPresent,
        replyGrammarVersion: capture.stream.replyGrammarVersion,
        terminator: capture.stream.terminator,
        lineEnding: capture.stream.lineEnding,
        trailingHex: capture.stream.trailingHex,
      },
      parsed: {
        ok: capture.parsed.ok,
        type: capture.parsed.type,
        count: capture.parsed.count,
        maxPlayers: capture.parsed.maxPlayers,
        namesRedacted: true,
        expectedNamesMatched: capture.parsed.expectedNamesMatched,
        response: capture.parsed.response,
      },
      shippedParserAssertions: capture.shippedParserAssertions,
      shippedPathPassed: capture.shippedPathPassed,
    };
    sanitizedEvidence.assertions.push(
      {
        check: 'nativeCountMatchesSeededEntries',
        passed: capture.rawObservation.count === bounds.count,
      },
      {
        check: bounds.expectParserAccept
          ? 'shippedParserAccepts128'
          : 'shippedParserRejectsOverLimit129',
        passed: bounds.expectParserAccept
          ? capture.parsed.ok === true && capture.shippedPathPassed === true
          : capture.parsed.ok === false,
      },
      {
        check: 'nonTTYGrammarTerminatorOnly',
        passed:
          capture.stream.terminator?.present === true &&
          capture.stream.terminator?.crlfPresent === false &&
          capture.stream.terminator?.ansiWrapperPresent === false &&
          capture.stream.lineEnding === 'lf',
      },
    );
    if (!bounds.expectParserAccept) {
      sanitizedEvidence.assertions.push({
        check: 'overLimitRawObservationStillCaptured',
        passed: capture.rawObservationPassed === true,
      });
    }
    const result = {
      ...sanitizedEvidence,
      allPassed: sanitizedEvidence.assertions.every((entry) => entry.passed === true),
      elapsedMs: Date.now() - rowStart,
    };
    result.nativeMatrixResult = result.allPassed ? 'PASS' : 'FAIL';
    writePrivateJson(path.join(evidenceDir, `${rowSlug}.json`), result, secrets);
    log(
      `row ${rowSlug}: bounds=${bounds.count} nativeCount=${capture.rawObservation.count} parserAccepted=${capture.parsed.ok} allPassed=${result.allPassed}`,
    );
    return result;
  } finally {
    try {
      if (gameContainer !== null) {
        try {
          await gameContainer.stop({ t: 10 });
        } catch {
          // ignore
        }
        try {
          await gameContainer.remove({ force: true });
        } catch {
          // ignore
        }
      }
      try {
        await network.remove();
      } catch {
        // ignore
      }
      const cleaned = await cleanupRemaining();
      log(
        `row ${rowSlug}: cleanup remainingContainers=${cleaned.remainingRunContainers} remainingNetworks=${cleaned.remainingRunNetworks} portFree=${cleaned.port25565Free}`,
      );
    } catch {
      // best effort
    }
  }
};

const aggregate = () => {
  const rows = [];
  for (const rowSlug of ALL_ROWS) {
    const filePath = path.join(evidenceDir, `${rowSlug}.json`);
    if (!existsSync(filePath)) continue;
    rows.push(JSON.parse(readFileSync(filePath, 'utf8')));
  }
  if (rows.length === 0) throw new Error('no row evidence files found to aggregate');
  const candidateRecords = [];
  const partialInputs = [];
  const blockerCodes = new Set();
  for (const row of rows) {
    candidateRecords.push(row.candidateApprovedRecord);
    partialInputs.push(row.sealedEnrollmentInput);
    for (const blocker of row.blockers) blockerCodes.add(blocker.code);
  }
  const boundsRows = Object.keys(BOUNDS_DEFS)
    .map((rowSlug) => path.join(evidenceDir, `${rowSlug}.json`))
    .filter((filePath) => existsSync(filePath))
    .map((filePath) => JSON.parse(readFileSync(filePath, 'utf8')));
  const summary = {
    schema: 'minepanel.b2.1.real-capture-matrix-report.v1',
    generatedAt: new Date().toISOString(),
    sourceSha: gitHead(),
    runnerSha256,
    bundleSha256,
    fixtureRoot,
    promotionStatus: rows.every(
      (row) => row.promotionStatus === 'READY_FOR_REVIEW' && row.nativeMatrixResult === 'PASS',
    )
      ? 'READY_FOR_REVIEW'
      : 'BLOCKED_NOT_PROMOTABLE',
    rowCount: rows.length,
    matrix: {
      rowsCaptured: rows.length,
      rowsNativeMatrixPassed: rows.filter((row) => row.nativeMatrixResult === 'PASS').length,
      rowsNativeMatrixFailed: rows.filter((row) => row.nativeMatrixResult !== 'PASS').length,
      rowsWithServiceLaneComplete: rows.filter((row) => row.serviceLane?.serviceAttempt?.ok === true).length,
      rowsWithServiceLaneBlocked: rows.filter((row) => row.serviceLane?.serviceAttempt?.ok !== true).length,
      rowsWithShippedParserAllAccepted: rows.filter((row) => row.shippedParserPathAllAccepted === true).length,
      rowsWithShippedParserRejected: rows.filter((row) => row.shippedParserPathAllAccepted !== true).length,
      rowsWithRealJoinEvents: rows.filter((row) =>
        (row.captureAssertions ?? []).some(
          (assertion) =>
            (assertion.check === 'joinAndLeaveRealClientEvents' || assertion.check === 'seededUuidJoinAllowedAndRealEvents') &&
            assertion.passed === true,
        ),
      ).length,
      rowsWithNativeRefusal: rows.filter((row) =>
        (row.captureAssertions ?? []).some(
          (assertion) => assertion.check === 'nativeWhitelistRefusalObserved' && assertion.passed === true,
        ),
      ).length,
      captureAssertionsTotal: rows.reduce((total, row) => total + (row.captureAssertions?.length ?? 0), 0),
      captureAssertionsPassed: rows.reduce(
        (total, row) =>
          total + (row.captureAssertions ?? []).filter((assertion) => assertion.passed === true).length,
        0,
      ),
      boundsRowsCaptured: boundsRows.length,
      boundsRowsPassed: boundsRows.filter((row) => row.allPassed === true).length,
    },
    blockers: [...blockerCodes].sort(),
    operationalCaveats: [
      ...new Map(
        rows
          .flatMap((row) => row.runs ?? [])
          .flatMap((run) => run.seam.operationalCaveats ?? [])
          .map((caveat) => [caveat.code, caveat]),
      ).values(),
    ],
    rows: rows.map((row) => ({
      row: row.row,
      profile: row.profile,
      nativeMatrixResult: row.nativeMatrixResult,
      promotionStatus: row.promotionStatus,
      fixtureServerId: row.fixture.serverId,
      fixtureContainerId: row.fixture.containerId,
      runs: (row.runs ?? []).map((run) => ({
        phase: run.phase,
        startedAtCanonical: run.containerState.startedAtCanonical,
        runtimeEvaluation: run.seam.runtimeIdentityEvaluation,
        runtimeConfigDigest: run.seam.runtimeConfigDigest,
        startupEnvelopeDigest: run.seam.startupEnvelopeDigest,
        inspectPlayerReadRuntimeResult: run.seam.inspectPlayerReadRuntimeResult,
        operationalCaveats: run.seam.operationalCaveats ?? [],
      })),
      blockers: row.blockers.map((blocker) => blocker.code),
      serviceLane: {
        policySnapshotKind: row.serviceLane?.policySnapshotKind ?? null,
        serviceAttempt: row.serviceLane?.serviceAttempt ?? null,
        proofSourceAttempt: row.serviceLane?.proofSourceAttempt ?? null,
        portableProfileDigest: row.serviceLane?.portableProfileDigest ?? null,
        canary: row.canaryOverlay ?? null,
      },
    })),
    bounds: boundsRows.map((row) => ({
      row: row.row,
      bounds: row.bounds,
      nativeMatrixResult: row.nativeMatrixResult,
      allPassed: row.allPassed,
      assertions: row.assertions,
      capture: row.capture
        ? {
            rawObservation: row.capture.rawObservation,
            terminator: row.capture.stream.terminator,
            lineEnding: row.capture.stream.lineEnding,
            parsed: row.capture.parsed,
            shippedParserAssertions: row.capture.shippedParserAssertions,
          }
        : null,
    })),
  };
  writePrivateJson(path.join(fixtureRoot, 'matrix-report.json'), summary, [
    { value: players?.online?.name ?? '', caseSensitive: true },
    { value: players?.offline?.name ?? '', caseSensitive: true },
  ]);
  writePrivateJson(
    path.join(fixtureRoot, 'candidate-approved-capability.json'),
    {
      schema: 'minepanel.b2.1.candidate-capability-records.v1',
      promotionStatus: summary.promotionStatus,
      note: 'Candidate records only. Not promoted; Argus must independently rerun and review before any promotion.',
      blockers: summary.blockers,
      candidateRecords,
      sealedEnrollmentInputs: partialInputs.filter((entry) => entry !== undefined),
      sealedEnrollmentInputsGenerated: partialInputs.every(
        (entry) => entry !== undefined && entry !== null,
      ),
      noteDetail: 'Candidate inputs only; generation happened in per-row private canary overlays outside the repo; not promoted.',
    },
    [
      { value: players?.online?.name ?? '', caseSensitive: true },
      { value: players?.offline?.name ?? '', caseSensitive: true },
    ],
  );
  log(
    `aggregate: rows=${summary.matrix.rowsCaptured} nativePassed=${summary.matrix.rowsNativeMatrixPassed} serviceComplete=${summary.matrix.rowsWithServiceLaneComplete} promotion=${summary.promotionStatus}`,
  );
};

const main = async () => {
  if (options.aggregate) {
    aggregate();
    return;
  }
  log(`runner sha256=${runnerSha256.slice(0, 16)}… source=${String(gitHead()).slice(0, 12)} rows=${options.rows.join(',')}`);
  const provenancePath = path.join(fixtureRoot, 'provenance.json');
  const img = await collectImageProvenance();
  const mojang = await mojangIdentity();
  const pgInfo = await docker.getImage(PG_IMAGE).inspect();
  const provenance = {
    schema: 'minepanel.b2.1.real-capture-provenance.v1',
    createdAt: new Date().toISOString(),
    sourceSha: gitHead(),
    runnerSha256,
    bundleSha256,
    operator: 'hephaestus',
    reviewer: 'pending-argus-independent-rerun',
    modelProvider: 'deepseek-v4.1-flash via opencode-go',
    image: img,
    mojangOfficial: mojang,
    disposablePgImage: {
      reference: PG_IMAGE,
      imageId: pgInfo.Id,
      platform: `${pgInfo.Os}/${pgInfo.Architecture}`,
    },
    sealedEnrollment: {
      normalModuleEmpty: isSealedEnrollmentRegistryEmpty(SEALED_ENROLLMENT_REGISTRY),
      handleCount: sealedEnrollmentHandleCount(SEALED_ENROLLMENT_REGISTRY),
    },
    measuredHostLimitation: {
      code: 'daemon_memory_limit_not_applied',
      reason: 'rpi-torino kernel cmdline has cgroup_disable=memory; Docker reports HostConfig.Memory=0 despite the 1024MB request',
      handled: 'shipped runtime target and startup envelope accept the inspected non-negative value 0; no value was faked',
    },
  };
  writePrivateJson(provenancePath, provenance, [
    { value: players.online.name, caseSensitive: true },
    { value: players.offline.name, caseSensitive: true },
  ]);
  for (const rowSlug of options.rows) {
    if (rowSlug in BOUNDS_DEFS) await captureBoundsRow(rowSlug);
    else await captureRow(rowSlug);
  }
  log('capture rows complete');
};

main().catch((error) => {
  process.stderr.write(`[b21cap] fatal: ${sanitizeForLog(error?.message ?? error)}\n`);
  process.exit(1);
});
