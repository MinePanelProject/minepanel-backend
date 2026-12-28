#!/usr/bin/env bun
/* eslint-disable */

// MinePanel Item 14 (extensions) Gate C increment 3 — real Docker evidence for
// the wired flag-off pipeline.
//
// Every container below is the real helper image built from
// `fs-helper/Dockerfile` and is driven through the repository's own
// `DockerService.createRestoreContainer` one-shot boundary (the exact user,
// network, cap-drop, read-only rootfs, tmpfs, pids/cpu, bind and label spec
// the services pass) with the repository's env/label/bind builders, receipt
// parsers and identity verifiers. The inspector fixture calls the real
// `ExtensionsInspectorService.inspectSealedSlot` class against the real daemon.
//
// No production flag is enabled: the harness only runs one-shot helper
// containers and the inspector class directly, like a host operator drill. It
// mutates nothing in the repository except the evidence file passed with --out.
//
// usage: bun scripts/extensions-gate-c-docker-proof.mjs [--out <path>]
//   env: EXTENSIONS_GATE_C_IMAGE (default minepanel-fs-helper:item14-gatec)
//        DOCKER_SOCKET (default /var/run/docker.sock)
//
// Requires: Linux docker daemon, uid 1000 (the helper enforces 1000:1000), the
// helper image present locally (docker build -f fs-helper/Dockerfile -t <tag> .).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Dockerode from 'dockerode';
import { ConfigService } from '@nestjs/config';
import { DockerService } from '../src/docker/docker.service.ts';
import { ExtensionsInspectorService } from '../src/extensions/extensions-inspector.service.ts';
import * as custody from '../src/extensions/extensions-custody.ts';
import * as inspector from '../src/extensions/extensions-inspector.ts';
import * as prestart from '../src/extensions/extensions-prestart.ts';
import * as d8verify from '../src/extensions/extensions-d8verify.ts';
import { SUPPORTED_EXTENSION_PROFILES } from '../src/extensions/extensions.profiles.ts';

const IMAGE_TAG = process.env.EXTENSIONS_GATE_C_IMAGE ?? 'minepanel-fs-helper:item14-gatec';
const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const LOG_MAX_BYTES = 8 * 1024;
const PAPER_PROFILE = SUPPORTED_EXTENSION_PROFILES.paper;

const failures = [];
const fail = (label, message) => {
  failures.push({ label, message });
};

// ---------------------------------------------------------------------------
// deterministic ids and digests
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const uuidFor = (label) => {
  const hex = crypto.createHash('sha256').update(`extensions-gate-c:${label}`).digest('hex');
  const value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  if (!UUID_RE.test(value)) throw new Error('generated uuid is not canonical v4');
  return value;
};

const sha256Hex = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// ---------------------------------------------------------------------------
// deterministic ZIP writer (no third-party archive dependency)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (buffer, seed = 0) => {
  let value = (seed ^ 0xffffffff) >>> 0;
  for (let index = 0; index < buffer.length; index += 1) {
    value = (CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8)) >>> 0;
  }
  return (value ^ 0xffffffff) >>> 0;
};

const buildZip = (entries) => {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const checksum = entry.crc === undefined ? crc32(data) : entry.crc;
    const method = entry.store === true ? 0 : 8;
    const payload =
      method === 0 ? data : entry.payload === undefined ? zlib.deflateRawSync(data, { level: 6 }) : entry.payload;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum >>> 0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, payload);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum >>> 0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += 30 + nameBytes.length + payload.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
};

const PLUGIN_YML = Buffer.from(
  [
    'name: gatec-fixture',
    'version: 1.0.0',
    'main: dev.minepanel.gatec.Fixture',
    'api-version: 1.21',
    '',
  ].join('\n'),
  'utf8',
);
const MANIFEST_MF = Buffer.from('Manifest-Version: 1.0\n', 'utf8');
const CLASS_BYTES = Buffer.from('CAFEBABE00000034gatec-fixture', 'utf8');

const buildValidJar = (classTag) =>
  buildZip([
    { name: 'META-INF/MANIFEST.MF', data: MANIFEST_MF },
    { name: 'plugin.yml', data: PLUGIN_YML },
    { name: `dev/minepanel/gatec/Fixture${classTag}.class`, data: CLASS_BYTES },
  ]);

const buildMissingDescriptorJar = () =>
  buildZip([
    { name: 'META-INF/MANIFEST.MF', data: MANIFEST_MF },
    { name: 'dev/minepanel/gatec/Fixture.class', data: CLASS_BYTES },
  ]);

const buildNestedArchiveJar = () =>
  buildZip([
    { name: 'plugin.yml', data: PLUGIN_YML },
    { name: 'lib/inner.jar', data: Buffer.from('PK\u0003\u0004nested', 'binary') },
  ]);

const buildEntryCapJar = () => {
  const entries = [];
  for (let index = 0; index < 8193; index += 1) {
    entries.push({
      name: `e/${String(index).padStart(5, '0')}.txt`,
      data: Buffer.alloc(0),
      store: true,
      crc: 0,
    });
  }
  return buildZip(entries);
};

const buildInflateBudgetJar = () => {
  const chunk = Buffer.alloc(64 * 1024 * 1024, 0);
  const checksum = crc32(chunk);
  const payload = zlib.deflateRawSync(chunk, { level: 6 });
  const entries = [];
  for (let index = 0; index < 4; index += 1) {
    entries.push({ name: `blob/${index}.bin`, data: chunk, payload, crc: checksum });
  }
  entries.push({ name: 'blob/last.bin', data: Buffer.alloc(1024, 0) });
  return buildZip(entries);
};

// ---------------------------------------------------------------------------
// host filesystem helpers
// ---------------------------------------------------------------------------

const writeSealed = (filePath, data, mode) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  fs.chmodSync(filePath, mode);
};

const treeSnapshot = (root) => {
  const entries = [];
  const walk = (dir, prefix) => {
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const stats = fs.lstatSync(full, { bigint: true });
      if (stats.isDirectory()) {
        entries.push({
          path: rel,
          type: 'dir',
          mode: (stats.mode & 0o7777n).toString(8),
          uid: String(stats.uid),
          gid: String(stats.gid),
          nlink: String(stats.nlink),
        });
        walk(full, rel);
        continue;
      }
      if (stats.isSymbolicLink()) {
        entries.push({ path: rel, type: 'symlink' });
        continue;
      }
      const digest = stats.isFile() ? sha256Hex(fs.readFileSync(full)) : null;
      entries.push({
        path: rel,
        type: 'file',
        mode: (stats.mode & 0o7777n).toString(8),
        uid: String(stats.uid),
        gid: String(stats.gid),
        nlink: String(stats.nlink),
        size: String(stats.size),
        sha256: digest,
      });
    }
  };
  walk(root, '');
  return {
    entries,
    digest: sha256Hex(Buffer.from(JSON.stringify(entries), 'utf8')),
  };
};

const statIdentity = (target) => {
  const stats = fs.statSync(target, { bigint: true });
  return {
    device: String(stats.dev),
    inode: String(stats.ino),
    mode: (stats.mode & 0o7777n).toString(8),
    uid: String(stats.uid),
    gid: String(stats.gid),
    nlink: String(stats.nlink),
  };
};

// ---------------------------------------------------------------------------
// recording DockerService (real implementation plus an evidence trail)
// ---------------------------------------------------------------------------

const describeCreate = (spec) => ({
  name: spec.name,
  image: spec.image,
  cmd: [...spec.cmd],
  env: { ...spec.env },
  labels: { ...spec.labels },
  binds: [...spec.binds],
  memoryBytes: spec.memoryBytes,
  nanoCpus: spec.nanoCpus,
  pidsLimit: spec.pidsLimit,
  user: '1000:1000',
  networkMode: 'none',
  capDrop: ['ALL'],
  securityOpt: ['no-new-privileges'],
  readonlyRootfs: true,
  tmpfs: { '/tmp': 'rw,nosuid,nodev,size=16m,mode=1777' },
});

const hostConfigOf = (raw) => ({
  memory: raw.HostConfig?.Memory ?? null,
  memorySwap: raw.HostConfig?.MemorySwap ?? null,
  nanoCpus: raw.HostConfig?.NanoCpus ?? null,
  pidsLimit: raw.HostConfig?.PidsLimit ?? null,
  networkMode: raw.HostConfig?.NetworkMode ?? null,
  readonlyRootfs: raw.HostConfig?.ReadonlyRootfs === true,
  capDrop: raw.HostConfig?.CapDrop ?? null,
  securityOpt: raw.HostConfig?.SecurityOpt ?? null,
  tmpfs: raw.HostConfig?.Tmpfs ?? null,
  user: raw.Config?.User ?? null,
  image: raw.Config?.Image ?? null,
});

class RecordingDockerService extends DockerService {
  constructor(docker, configService) {
    super(docker, configService);
    this.rawDocker = docker;
    this.events = [];
  }

  async createRestoreContainer(spec) {
    this.events.push({ op: 'create', create: describeCreate(spec) });
    const id = await super.createRestoreContainer(spec);
    this.events.push({ op: 'created', id });
    return id;
  }

  async startContainer(id) {
    this.events.push({ op: 'start', id });
    return super.startContainer(id);
  }

  async waitRestoreContainer(id, timeoutMs) {
    const waited = await super.waitRestoreContainer(id, timeoutMs);
    this.events.push({ op: 'wait', id, exitCode: waited.exitCode });
    return waited;
  }

  async inspectRestoreContainer(id) {
    const inspected = await super.inspectRestoreContainer(id);
    let hostConfig = null;
    try {
      const raw = await this.rawDocker.getContainer(id).inspect();
      hostConfig = hostConfigOf(raw);
    } catch {
      hostConfig = null;
    }
    this.events.push({
      op: 'inspect',
      id,
      image: inspected.image,
      running: inspected.running,
      status: inspected.status,
      exitCode: inspected.exitCode,
      mounts: inspected.mounts,
      labels: inspected.labels,
      hostConfig,
    });
    return inspected;
  }

  async readRestoreContainerLogs(id, since, maxBytes) {
    const logs = await super.readRestoreContainerLogs(id, since, maxBytes);
    this.events.push({ op: 'logs', id, text: logs });
    return logs;
  }

  async removeContainer(id, force) {
    this.events.push({ op: 'remove', id, force: force === true });
    return super.removeContainer(id, force);
  }

  takeEvents() {
    const taken = this.events;
    this.events = [];
    return taken;
  }
}

// ---------------------------------------------------------------------------
// harness state
// ---------------------------------------------------------------------------

if (typeof process.getuid === 'function' && process.getuid() !== 1000) {
  throw new Error('the helper enforces uid:gid 1000:1000; run this harness as uid 1000');
}

const dockerode = new Dockerode({ socketPath: SOCKET });
const recording = new RecordingDockerService(dockerode, new ConfigService({}));
const evidence = {
  generatedAt: new Date().toISOString(),
  harness: 'scripts/extensions-gate-c-docker-proof.mjs',
  host: {},
  image: {},
  fixtures: [],
  cleanup: {},
  failures,
  ok: false,
};

// ---------------------------------------------------------------------------
// one-shot helper runner (mirrors ExtensionsCustodyService.invokeHelper)
// ---------------------------------------------------------------------------

const runOneShot = async (label, spec, timeoutMs) => {
  recording.takeEvents();
  const record = { label, create: describeCreate(spec), exitCode: null, logs: '' };
  let containerId = null;
  try {
    containerId = await recording.createRestoreContainer(spec);
    record.containerId = containerId;
    await recording.startContainer(containerId);
    const waited = await recording.waitRestoreContainer(containerId, timeoutMs);
    record.exitCode = waited.exitCode;
    const inspected = await recording.inspectRestoreContainer(containerId);
    record.inspect = {
      id: inspected.id,
      image: inspected.image,
      running: inspected.running,
      status: inspected.status,
      exitCode: inspected.exitCode,
      mounts: inspected.mounts,
      labels: inspected.labels,
    };
    record.logs = await recording.readRestoreContainerLogs(
      containerId,
      inspected.startedAt === '' ? new Date(0).toISOString() : inspected.startedAt,
      LOG_MAX_BYTES,
    );
  } catch (error) {
    record.error = error instanceof Error ? error.name : 'unknown_error';
    record.errorMessage =
      error instanceof Error && typeof error.message === 'string' ? error.message.slice(0, 200) : '';
  } finally {
    if (containerId !== null) {
      try {
        await recording.removeContainer(containerId, true);
        record.removed = true;
      } catch {
        record.removed = false;
      }
    } else {
      record.removed = false;
    }
  }
  record.events = recording.takeEvents();
  const inspectedEvent = record.events.find((event) => event.op === 'inspect');
  record.hostConfig = inspectedEvent?.hostConfig ?? null;
  return record;
};

// ---------------------------------------------------------------------------
// typed receipts
// ---------------------------------------------------------------------------

const custodyOutcome = (record, request) => {
  if (record.exitCode === 0) {
    const line = custody.parseExtensionCustodyReceiptLine(record.logs);
    if (line === null) return { kind: 'invalid' };
    return custody.parseExtensionCustodyReceipt(line, request);
  }
  return { kind: 'refused', reason: custody.parseExtensionCustodyPolicyRefusal(record.logs) };
};

const prestartOutcome = (record, request) => {
  if (record.exitCode === 0) {
    const line = prestart.parseExtensionPrestartReceiptLine(record.logs);
    if (line === null) return { kind: 'invalid' };
    return prestart.parseExtensionPrestartReceipt(line, request);
  }
  return { kind: 'refused', reason: prestart.parseExtensionPrestartPolicyRefusal(record.logs) };
};

const d8Outcome = (record, request) => {
  if (record.exitCode === 0) {
    const line = d8verify.parseExtensionD8VerifyReceiptLine(record.logs);
    if (line === null) return { kind: 'invalid' };
    return d8verify.parseExtensionD8VerifyReceipt(line, request);
  }
  return { kind: 'refused', reason: d8verify.parseExtensionD8VerifyPolicyRefusal(record.logs) };
};

// ---------------------------------------------------------------------------
// shared ids and fixture roots
// ---------------------------------------------------------------------------

const ids = {
  serverId: uuidFor('server'),
  enrollmentId: uuidFor('enrollment'),
  packageId: uuidFor('package'),
  packageIdF1: uuidFor('package-f1'),
  releaseA: uuidFor('release-a'),
  releaseB: uuidFor('release-b'),
  releaseC: uuidFor('release-c'),
  backupId: uuidFor('backup'),
};

const JAR_A = buildValidJar('A');
const JAR_B = buildValidJar('B');
const DIGEST_A = sha256Hex(JAR_A);
const DIGEST_B = sha256Hex(JAR_B);

const EXPECT_A = { version: '1.0.0', loaderIds: ['gatec-fixture'], requires: [], conflicts: [] };

const makeRoots = (pass) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `minepanel-ext-gatec-${pass}-`));
  const roots = {
    root,
    inbox: path.join(root, 'inbox'),
    state: path.join(root, 'state'),
    mcdata: path.join(root, 'mcdata'),
    backups: path.join(root, 'backups'),
    probe: path.join(root, 'probe'),
    data: path.join(root, 'd8data'),
  };
  fs.mkdirSync(roots.inbox, { recursive: true, mode: 0o755 });
  fs.mkdirSync(roots.state, { recursive: true, mode: 0o755 });
  fs.mkdirSync(roots.backups, { recursive: true, mode: 0o755 });
  fs.mkdirSync(roots.probe, { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(roots.data, ids.serverId, 'world'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(roots.data, ids.serverId, 'world', 'level.dat'), Buffer.alloc(4096, 7));
  fs.writeFileSync(path.join(roots.data, ids.serverId, 'world', 'region.mca'), Buffer.alloc(2048, 3));
  fs.writeFileSync(path.join(roots.data, ids.serverId, 'server.properties'), 'level-name=world\n');
  roots.liveRoot = prestart.extensionPrestartLoaderDir({
    bindSource: roots.mcdata,
    serverId: ids.serverId,
    provider: 'paper',
  });
  fs.mkdirSync(roots.liveRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(roots.mcdata, ids.serverId), 0o700);
  fs.chmodSync(roots.mcdata, 0o700);
  fs.chmodSync(roots.liveRoot, 0o700);
  return roots;
};

const inboxLeaf = (roots, releaseId, bytes) => {
  const leaf = path.join(roots.inbox, `${releaseId}.jar`);
  fs.rmSync(leaf, { force: true });
  writeSealed(leaf, bytes, 0o440);
  return leaf;
};

const liveIdentity = (roots) => statIdentity(roots.liveRoot);

const custodyRequest = (roots, overrides) => ({
  verb: 'intake',
  serverId: ids.serverId,
  enrollmentId: ids.enrollmentId,
  operationId: uuidFor('op'),
  packageId: ids.packageId,
  releaseId: ids.releaseA,
  sha256: DIGEST_A,
  bytes: JAR_A.length,
  phase: 'STAGED',
  expected: null,
  actual: null,
  inboxRoot: roots.inbox,
  stateRoot: roots.state,
  ...overrides,
});

const publishRequest = (roots, overrides) => {
  const identity = liveIdentity(roots);
  return {
    verb: 'publish',
    serverId: ids.serverId,
    enrollmentId: ids.enrollmentId,
    operationId: uuidFor('op'),
    packageId: ids.packageId,
    releaseId: ids.releaseA,
    sha256: DIGEST_A,
    bytes: JAR_A.length,
    phase: custody.EXTENSIONS_CUSTODY_PUBLISH_PHASE,
    expected: null,
    actual: null,
    inboxRoot: null,
    stateRoot: roots.state,
    action: 'enable',
    targetEnabled: true,
    previous: null,
    liveRoot: roots.liveRoot,
    liveDevice: identity.device,
    liveInode: identity.inode,
    targetState: 'stopped',
    ...overrides,
  };
};

const inspectShape = (record) => ({
  id: record.inspect.id,
  image: record.inspect.image,
  labels: record.inspect.labels,
  mounts: record.inspect.mounts,
  running: record.inspect.running,
  status: record.inspect.status,
  startedAt: '',
  pid: 0,
  exitCode: record.inspect.exitCode,
});

const runCustody = async (roots, request, bindOverride) => {
  const binds =
    bindOverride === undefined
      ? request.verb === 'publish'
        ? [...custody.extensionCustodyPublishBinds(request)]
        : [...custody.extensionCustodyBinds(request)]
      : bindOverride;
  const env =
    request.verb === 'publish'
      ? custody.extensionCustodyPublishEnv(request)
      : custody.extensionCustodyEnv(request);
  const labels = custody.extensionCustodyLabels(request);
  const record = await runOneShot(
    `custody:${request.verb}`,
    {
      name: custody.extensionCustodyContainerName(request.operationId),
      image: evidence.image.ref,
      cmd: ['custody', request.verb],
      env,
      labels,
      binds,
      memoryBytes: custody.EXTENSIONS_CUSTODY_MEMORY_BYTES,
      nanoCpus: custody.EXTENSIONS_CUSTODY_NANO_CPUS,
      pidsLimit: custody.EXTENSIONS_CUSTODY_PIDS,
    },
    custody.EXTENSIONS_CUSTODY_TIMEOUT_MS,
  );
  record.identityOk =
    record.inspect === undefined
      ? null
      : custody.verifyExtensionCustodyInspect(inspectShape(record), {
          image: evidence.image.ref,
          labels,
          binds,
        });
  record.parsed = custodyOutcome(record, request);
  return record;
};

const runPrestart = async (roots, expected, operationLabel) => {
  const request = { serverId: ids.serverId, enrollmentId: ids.enrollmentId, expected };
  const bind = prestart.extensionPrestartLoaderBind(roots.liveRoot);
  const labels = prestart.extensionPrestartLabels(ids.serverId);
  const record = await runOneShot(
    `prestart:${operationLabel}`,
    {
      name: prestart.extensionPrestartContainerName(ids.serverId),
      image: evidence.image.ref,
      cmd: ['prestart'],
      env: prestart.extensionPrestartEnv(request),
      labels,
      binds: [bind],
      memoryBytes: prestart.EXTENSIONS_PRESTART_MEMORY_BYTES,
      nanoCpus: prestart.EXTENSIONS_PRESTART_NANO_CPUS,
      pidsLimit: prestart.EXTENSIONS_PRESTART_PIDS,
    },
    prestart.EXTENSIONS_PRESTART_TIMEOUT_MS,
  );
  record.identityOk =
    record.inspect === undefined
      ? null
      : custody.verifyExtensionCustodyInspect(inspectShape(record), {
          image: evidence.image.ref,
          labels,
          binds: [bind],
        });
  record.parsed = prestartOutcome(record, request);
  return record;
};

const runD8Verify = async (pairDir, request, label) => {
  const bind = d8verify.extensionD8VerifyPairBind(pairDir);
  const labels = d8verify.extensionD8VerifyLabels(request);
  const record = await runOneShot(
    `verify-pair:${label}`,
    {
      name: d8verify.extensionD8VerifyContainerName(request.operationId),
      image: evidence.image.ref,
      cmd: ['verify-pair'],
      env: d8verify.extensionD8VerifyEnv(request),
      labels,
      binds: [bind],
      memoryBytes: d8verify.EXTENSIONS_D8_VERIFY_MEMORY_BYTES,
      nanoCpus: d8verify.EXTENSIONS_D8_VERIFY_NANO_CPUS,
      pidsLimit: d8verify.EXTENSIONS_D8_VERIFY_PIDS,
    },
    d8verify.EXTENSIONS_D8_VERIFY_TIMEOUT_MS,
  );
  record.identityOk =
    record.inspect === undefined
      ? null
      : d8verify.verifyExtensionD8VerifyInspect(inspectShape(record), {
          image: evidence.image.ref,
          labels,
          bind,
        });
  record.parsed = d8Outcome(record, request);
  return record;
};

// ---------------------------------------------------------------------------
// D-8 checkpoint pair produced by the real helper backup producer
// ---------------------------------------------------------------------------

const produceD8Pair = async (roots, label) => {
  const tokenFile = path.join(roots.root, `producer-token-${label}`);
  fs.writeFileSync(tokenFile, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o444 });
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const name = `minepanel-ext-gatec-producer-${label}`;
  const port = 18091 + Math.floor(Math.random() * 200);
  const env = [
    'FS_HELPER_BIND=0.0.0.0:8091',
    'FS_HELPER_SECRET_FILE=/run/secrets/fs-helper-token',
    'FS_DATA_ROOT=/data',
    'FS_PROBE_ROOT=/probe',
    'FS_BACKUP_ROOT=/backups',
    `FS_BACKUP_QUOTA_BYTES=${String(64 * 1024 * 1024)}`,
    'MIN_FREE_DISK_MB=1',
  ];
  const binds = [
    `${roots.data}:/data:ro`,
    `${roots.probe}:/probe:rw`,
    `${roots.backups}:/backups:rw`,
    `${tokenFile}:/run/secrets/fs-helper-token:ro`,
  ];
  const labels = { 'gatec.role': 'd8-backup-producer' };
  const record = {
    label,
    createArgs: {
      name,
      image: evidence.image.ref,
      env: [...env],
      labels: { ...labels },
      binds: [...binds],
      portBinding: `127.0.0.1:${port}->8091/tcp`,
      user: '1000:1000',
      networkMode: 'bridge (D-8 backup producer, not the artifact lane)',
      tokenFile: path.basename(tokenFile),
    },
  };
  let containerId = null;
  try {
    const container = await dockerode.createContainer({
      name,
      Image: evidence.image.ref,
      Env: env,
      Labels: labels,
      User: '1000:1000',
      HostConfig: {
        Binds: binds,
        NetworkMode: 'bridge',
        PortBindings: { '8091/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
        PidsLimit: 64,
      },
    });
    containerId = container.id;
    await container.start();
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    let versionOk = false;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/v1/version`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (response.ok) {
          versionOk = true;
          break;
        }
      } catch {
        // producer still starting
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    record.versionOk = versionOk;
    if (!versionOk) throw new Error('producer version endpoint never became ready');
    const created = await fetch(`${base}/v1/backups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: ids.serverId,
        backupId: ids.backupId,
        minecraftVersion: '1.21.1',
        deadlineAt: new Date(Date.now() + 120_000).toISOString().replace(/\.\d{3}Z$/u, 'Z'),
        limits: {
          archiveBytes: 32 * 1024 * 1024,
          sourceBytes: 32 * 1024 * 1024,
          entries: 1000,
          fileBytes: 16 * 1024 * 1024,
          durationMs: 60_000,
        },
      }),
    });
    record.createStatus = created.status;
    let status = await created.json();
    record.createState = status?.state ?? null;
    const pollDeadline = Date.now() + 60_000;
    while (Date.now() < pollDeadline && status?.state !== 'SUCCEEDED') {
      if (status?.state === 'FAILED' || status?.state === 'CANCELLED') break;
      await new Promise((resolve) => setTimeout(resolve, 150));
      const polled = await fetch(`${base}/v1/backups/${ids.serverId}/${ids.backupId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      status = await polled.json();
    }
    record.finalState = status?.state ?? null;
    record.manifest = status?.manifest ?? null;
    record.manifestSha256 = status?.manifestSha256 ?? null;
    record.error = status?.error ?? null;
  } catch (error) {
    record.error = error instanceof Error ? error.message.slice(0, 200) : 'unknown_error';
  } finally {
    if (containerId !== null) {
      try {
        await dockerode.getContainer(containerId).remove({ force: true });
        record.removed = true;
      } catch {
        record.removed = false;
      }
    }
  }
  return record;
};

const d8VerifyRequestFor = (roots, manifest, manifestSha256, operationLabel) => {
  const pairDir = d8verify.extensionD8PairDirHost({
    backupRoot: roots.backups,
    serverId: ids.serverId,
    backupId: ids.backupId,
  });
  if (pairDir === null) throw new Error('pair dir is not canonical');
  return {
    serverId: ids.serverId,
    backupId: ids.backupId,
    enrollmentId: ids.enrollmentId,
    operationId: uuidFor(`d8-verify-${operationLabel}`),
    minecraftVersion: manifest.version,
    archiveBytes: manifest.archiveBytes,
    sourceBytes: manifest.sourceBytes,
    largestFileBytes: manifest.largestFileBytes,
    entries: manifest.entries,
    archiveSha256: manifest.sha256,
    manifestSha256,
    pairDirHost: pairDir,
  };
};

// ---------------------------------------------------------------------------
// checks and receipt normalization
// ---------------------------------------------------------------------------

const check = (fixture, name, ok, detail) => {
  fixture.checks.push({ name, ok: ok === true, detail: detail === undefined ? null : detail });
  if (ok !== true) fail(`${fixture.id}:${name}`, JSON.stringify(detail === undefined ? null : detail));
  return ok === true;
};

const structuralReceipt = (parsed) => {
  if (parsed === null || parsed === undefined) return null;
  if (parsed.kind === 'ok') {
    const copy = { ...parsed.receipt };
    delete copy.inode;
    delete copy.device;
    delete copy.rootInode;
    delete copy.rootDevice;
    delete copy.archiveDevice;
    delete copy.archiveInode;
    delete copy.manifestDevice;
    delete copy.manifestInode;
    delete copy.operationId;
    return copy;
  }
  return parsed;
};

const hardeningOk = (hostConfig) =>
  hostConfig !== null &&
  hostConfig.networkMode === 'none' &&
  hostConfig.readonlyRootfs === true &&
  Array.isArray(hostConfig.capDrop) &&
  hostConfig.capDrop.includes('ALL') &&
  Array.isArray(hostConfig.securityOpt) &&
  hostConfig.securityOpt.includes('no-new-privileges') &&
  hostConfig.user === '1000:1000' &&
  hostConfig.image === evidence.image.ref;

// ---------------------------------------------------------------------------
// the wired pipeline sequence (install -> enable -> update -> rollback)
// ---------------------------------------------------------------------------

const runPipeline = async (pass, roots, fixtures) => {
  const fixture = {
    id: `F3-${pass}`,
    title: `wired publish pipeline (${pass})`,
    pass,
    steps: [],
    checks: [],
    observations: {},
  };
  fixtures.push(fixture);
  const step = async (name, record) => {
    fixture.steps.push({ name, ...record });
    return record;
  };
  const enabledExpected = (sha, bytes) => [{ leaf: `mp-${ids.packageId}.jar`, sha256: sha, bytes }];
  const liveLeaf = path.join(roots.liveRoot, `mp-${ids.packageId}.jar`);
  const scratch = path.join(roots.liveRoot, '.minepanel-tmp');
  const inspectWithService = async (slotPath, bytes, digest, label) => {
    const target = {
      serverId: ids.serverId,
      operationId: uuidFor(`inspect-${label}`),
      packageId: ids.packageId,
      profile: PAPER_PROFILE,
      slotPath,
      slotBytes: bytes,
      slotSha256: digest,
    };
    const result = await inspectorService.inspectSealedSlot({ target, expectation: EXPECT_A });
    return { result, events: recording.takeEvents(), target };
  };

  // install A (disabled)
  inboxLeaf(roots, ids.releaseA, JAR_A);
  const installOp = uuidFor(`install-${pass}`);
  const intakeA = await step(
    'install:intake',
    await runCustody(
      roots,
      custodyRequest(roots, {
        operationId: installOp,
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  const storeLeafA = path.join(roots.state, ids.serverId, 'packages', ids.packageId, `${DIGEST_A}.jar`);
  const storeA = fs.existsSync(storeLeafA) ? statIdentity(storeLeafA) : null;
  check(
    fixture,
    'install_intake_store_created',
    intakeA.parsed?.kind === 'ok' &&
      intakeA.parsed.receipt.store === 'created' &&
      intakeA.identityOk === true &&
      hardeningOk(intakeA.hostConfig),
    { parsed: structuralReceipt(intakeA.parsed), hostConfig: intakeA.hostConfig },
  );
  check(
    fixture,
    'store_leaf_0400_one_link',
    storeA !== null &&
      storeA.mode === '400' &&
      storeA.nlink === '1' &&
      storeA.uid === '1000' &&
      sha256Hex(fs.readFileSync(storeLeafA)) === DIGEST_A,
    storeA,
  );

  const inspectA = await step('install:inspect', await inspectWithService(storeLeafA, JAR_A.length, DIGEST_A, `install-${pass}`));
  check(fixture, 'install_inspector_ok', inspectA.result?.ok === true && inspectA.result.receipt.slotSha256 === DIGEST_A, inspectA.result);

  const intentA = await step(
    'install:journal-intent',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: installOp,
        phase: 'PUBLISH_INTENT',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(fixture, 'install_journal_intent', intentA.parsed?.kind === 'ok', structuralReceipt(intentA.parsed));

  const publishInstall = await step(
    'install:publish',
    await runCustody(
      roots,
      publishRequest(roots, {
        operationId: installOp,
        action: 'install',
        targetEnabled: false,
        previous: null,
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  const journalPathA = path.join(roots.state, ids.serverId, 'ops', installOp, 'journal.json');
  const journalA = fs.existsSync(journalPathA) ? JSON.parse(fs.readFileSync(journalPathA, 'utf8')) : null;
  check(
    fixture,
    'install_publish_disabled_no_live_leaf',
    publishInstall.parsed?.kind === 'ok' &&
      publishInstall.parsed.receipt.entries === 0 &&
      publishInstall.identityOk === true &&
      !fs.existsSync(liveLeaf) &&
      !fs.existsSync(scratch),
    {
      parsed: structuralReceipt(publishInstall.parsed),
      liveLeafExists: fs.existsSync(liveLeaf),
      scratchExists: fs.existsSync(scratch),
    },
  );
  const journalIdentity = fs.existsSync(journalPathA) ? statIdentity(journalPathA) : null;
  check(
    fixture,
    'install_journal_succeeded_0600',
    journalA !== null &&
      journalA.phase === 'SUCCEEDED' &&
      journalIdentity.mode === '600' &&
      journalIdentity.uid === '1000',
    { phase: journalA?.phase ?? null, journalIdentity },
  );

  // enable A
  const enableOp = uuidFor(`enable-${pass}`);
  const journalEnable = await step(
    'enable:journal-stage',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: enableOp,
        phase: 'STAGED',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(fixture, 'enable_journal_stage', journalEnable.parsed?.kind === 'ok', structuralReceipt(journalEnable.parsed));
  const intentEnable = await step(
    'enable:journal-intent',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: enableOp,
        phase: 'PUBLISH_INTENT',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(fixture, 'enable_journal_intent', intentEnable.parsed?.kind === 'ok', structuralReceipt(intentEnable.parsed));
  const publishEnable = await step(
    'enable:publish',
    await runCustody(
      roots,
      publishRequest(roots, {
        operationId: enableOp,
        action: 'enable',
        targetEnabled: true,
        previous: null,
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  const liveA = fs.existsSync(liveLeaf) ? statIdentity(liveLeaf) : null;
  check(
    fixture,
    'enable_publishes_live_leaf_0400',
    publishEnable.parsed?.kind === 'ok' &&
      publishEnable.parsed.receipt.entries === 1 &&
      publishEnable.identityOk === true &&
      liveA !== null &&
      liveA.mode === '400' &&
      liveA.uid === '1000' &&
      liveA.nlink === '1' &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_A &&
      !fs.existsSync(scratch),
    { parsed: structuralReceipt(publishEnable.parsed), live: liveA, scratchExists: fs.existsSync(scratch) },
  );
  const liveRootIdentity = liveIdentity(roots);
  check(
    fixture,
    'live_root_private_0700',
    liveRootIdentity.mode === '700' && liveRootIdentity.uid === '1000' && liveRootIdentity.nlink !== undefined,
    liveRootIdentity,
  );

  const prestartEnable = await step(
    'enable:prestart',
    await runPrestart(roots, enabledExpected(DIGEST_A, JAR_A.length), `enable-${pass}`),
  );
  check(
    fixture,
    'prestart_scan_live_tree_ok',
    prestartEnable.parsed?.kind === 'ok' &&
      prestartEnable.parsed.receipt.entries === 1 &&
      prestartEnable.parsed.receipt.rootDevice === liveRootIdentity.device &&
      prestartEnable.parsed.receipt.rootInode === liveRootIdentity.inode &&
      prestartEnable.identityOk === true &&
      hardeningOk(prestartEnable.hostConfig),
    { parsed: structuralReceipt(prestartEnable.parsed), liveRootIdentity },
  );

  // update to B
  inboxLeaf(roots, ids.releaseB, JAR_B);
  const updateOp = uuidFor(`update-${pass}`);
  const intakeB = await step(
    'update:intake',
    await runCustody(
      roots,
      custodyRequest(roots, {
        operationId: updateOp,
        releaseId: ids.releaseB,
        sha256: DIGEST_B,
        bytes: JAR_B.length,
      }),
    ),
  );
  const storeLeafB = path.join(roots.state, ids.serverId, 'packages', ids.packageId, `${DIGEST_B}.jar`);
  check(
    fixture,
    'update_intake_store_created',
    intakeB.parsed?.kind === 'ok' && intakeB.parsed.receipt.store === 'created',
    structuralReceipt(intakeB.parsed),
  );
  const inspectB = await step('update:inspect', await inspectWithService(storeLeafB, JAR_B.length, DIGEST_B, `update-${pass}`));
  check(fixture, 'update_inspector_ok', inspectB.result?.ok === true, inspectB.result);
  const intentUpdate = await step(
    'update:journal-intent',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: updateOp,
        phase: 'PUBLISH_INTENT',
        releaseId: ids.releaseB,
        sha256: DIGEST_B,
        bytes: JAR_B.length,
      }),
    ),
  );
  check(fixture, 'update_journal_intent', intentUpdate.parsed?.kind === 'ok', structuralReceipt(intentUpdate.parsed));
  const previousA = {
    leaf: `mp-${ids.packageId}.jar`,
    inode: publishEnable.parsed?.kind === 'ok' ? publishEnable.parsed.receipt.inode : '0',
    device: publishEnable.parsed?.kind === 'ok' ? publishEnable.parsed.receipt.device : '0',
    bytes: JAR_A.length,
    sha256: DIGEST_A,
  };
  const publishUpdate = await step(
    'update:publish',
    await runCustody(
      roots,
      publishRequest(roots, {
        operationId: updateOp,
        action: 'update',
        targetEnabled: true,
        previous: previousA,
        releaseId: ids.releaseB,
        sha256: DIGEST_B,
        bytes: JAR_B.length,
      }),
    ),
  );
  const liveB = fs.existsSync(liveLeaf) ? statIdentity(liveLeaf) : null;
  check(
    fixture,
    'update_exchanges_live_leaf',
    publishUpdate.parsed?.kind === 'ok' &&
      publishUpdate.parsed.receipt.entries === 1 &&
      liveB !== null &&
      liveB.mode === '400' &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_B &&
      !fs.existsSync(scratch) &&
      fs.existsSync(storeLeafA) &&
      fs.existsSync(storeLeafB),
    { parsed: structuralReceipt(publishUpdate.parsed), live: liveB },
  );
  const prestartUpdate = await step(
    'update:prestart',
    await runPrestart(roots, enabledExpected(DIGEST_B, JAR_B.length), `update-${pass}`),
  );
  check(
    fixture,
    'update_prestart_scan_ok',
    prestartUpdate.parsed?.kind === 'ok' && prestartUpdate.parsed.receipt.entries === 1,
    structuralReceipt(prestartUpdate.parsed),
  );

  // D-8 checkpoint pair + verify-pair on the real pair
  const producer = await step('checkpoint:producer', await produceD8Pair(roots, pass));
  check(
    fixture,
    'd8_pair_produced',
    producer.finalState === 'SUCCEEDED' &&
      typeof producer.manifestSha256 === 'string' &&
      producer.manifest !== null &&
      producer.manifest !== undefined,
    { state: producer.finalState, error: producer.error ?? null },
  );
  const d8Request =
    producer.finalState === 'SUCCEEDED' && producer.manifest !== null && producer.manifest !== undefined
      ? d8VerifyRequestFor(roots, producer.manifest, producer.manifestSha256, pass)
      : null;
  const verifyPair =
    d8Request === null
      ? { parsed: { kind: 'refused', reason: 'PAIR_NOT_PRODUCED' }, identityOk: null, hostConfig: null, create: { binds: [] } }
      : await runD8Verify(d8Request.pairDirHost, d8Request, pass);
  await step('checkpoint:verify-pair', verifyPair);
  check(
    fixture,
    'd8_verify_pair_ok',
    verifyPair.parsed?.kind === 'ok' &&
      verifyPair.identityOk === true &&
      hardeningOk(verifyPair.hostConfig) &&
      verifyPair.parsed.receipt.archiveBytes === producer.manifest.archiveBytes &&
      verifyPair.parsed.receipt.entries === producer.manifest.entries,
    { parsed: verifyPair.parsed?.kind === 'ok' ? structuralReceipt(verifyPair.parsed) : verifyPair.parsed },
  );

  // rollback to A with the inbox source removed
  const inboxPathA = path.join(roots.inbox, `${ids.releaseA}.jar`);
  fs.rmSync(inboxPathA, { force: true });
  check(fixture, 'rollback_inbox_source_removed', !fs.existsSync(inboxPathA), null);
  const rollbackOp = uuidFor(`rollback-${pass}`);
  const verifyA = await step(
    'rollback:custody-verify',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'verify',
        operationId: rollbackOp,
        phase: 'STAGED',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(
    fixture,
    'rollback_custody_verify_ok',
    verifyA.parsed?.kind === 'ok' &&
      verifyA.parsed.receipt.store === 'verified' &&
      verifyA.identityOk === true &&
      verifyA.create.binds.every((bind) => !bind.includes('/inbox')),
    { parsed: structuralReceipt(verifyA.parsed), binds: verifyA.create.binds },
  );
  const journalRollback = await step(
    'rollback:journal-stage',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: rollbackOp,
        phase: 'STAGED',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(fixture, 'rollback_journal_stage', journalRollback.parsed?.kind === 'ok', structuralReceipt(journalRollback.parsed));
  const inspectRollback = await step(
    'rollback:inspect',
    await inspectWithService(storeLeafA, JAR_A.length, DIGEST_A, `rollback-${pass}`),
  );
  check(fixture, 'rollback_inspector_ok', inspectRollback.result?.ok === true, inspectRollback.result);
  const intentRollback = await step(
    'rollback:journal-intent',
    await runCustody(
      roots,
      custodyRequest(roots, {
        verb: 'journal',
        operationId: rollbackOp,
        phase: 'PUBLISH_INTENT',
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(fixture, 'rollback_journal_intent', intentRollback.parsed?.kind === 'ok', structuralReceipt(intentRollback.parsed));
  const previousB = {
    leaf: `mp-${ids.packageId}.jar`,
    inode: publishUpdate.parsed?.kind === 'ok' ? publishUpdate.parsed.receipt.inode : '0',
    device: publishUpdate.parsed?.kind === 'ok' ? publishUpdate.parsed.receipt.device : '0',
    bytes: JAR_B.length,
    sha256: DIGEST_B,
  };
  const publishRollback = await step(
    'rollback:publish',
    await runCustody(
      roots,
      publishRequest(roots, {
        operationId: rollbackOp,
        action: 'rollback',
        targetEnabled: true,
        previous: previousB,
        releaseId: ids.releaseA,
        sha256: DIGEST_A,
        bytes: JAR_A.length,
      }),
    ),
  );
  check(
    fixture,
    'rollback_restores_checkpoint',
    publishRollback.parsed?.kind === 'ok' &&
      fs.existsSync(liveLeaf) &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_A &&
      statIdentity(liveLeaf).mode === '400' &&
      !fs.existsSync(scratch) &&
      publishRollback.create.binds.every((bind) => !bind.includes('/inbox')),
    {
      parsed: structuralReceipt(publishRollback.parsed),
      live: fs.existsSync(liveLeaf) ? statIdentity(liveLeaf) : null,
    },
  );
  const prestartRollback = await step(
    'rollback:prestart',
    await runPrestart(roots, enabledExpected(DIGEST_A, JAR_A.length), `rollback-${pass}`),
  );
  check(
    fixture,
    'rollback_prestart_scan_ok',
    prestartRollback.parsed?.kind === 'ok' && prestartRollback.parsed.receipt.entries === 1,
    structuralReceipt(prestartRollback.parsed),
  );

  fixture.liveTree = treeSnapshot(roots.liveRoot);
  fixture.stateTree = treeSnapshot(roots.state);
  check(
    fixture,
    'no_residue_after_pipeline',
    fixture.liveTree.entries.length === 1 &&
      fixture.liveTree.entries[0].path === `mp-${ids.packageId}.jar` &&
      fixture.liveTree.entries[0].mode === '400' &&
      fixture.liveTree.entries.every((entry) => !entry.path.includes('.minepanel-tmp')),
    fixture.liveTree,
  );

  fixture.observations.producer = producer;
  fixture.observations.d8Request = d8Request;
  return fixture;
};

// ---------------------------------------------------------------------------
// F1 — custody intake on the real single-file bind-mount topology
// ---------------------------------------------------------------------------

const fixtureCustodyIntake = async (roots) => {
  const fixture = {
    id: 'F1',
    title: 'custody intake on the real single-file bind topology',
    cases: [],
    checks: [],
    observations: {},
  };
  const leaf = inboxLeaf(roots, ids.releaseA, JAR_A);
  const positive = await runCustody(
    roots,
    custodyRequest(roots, {
      operationId: uuidFor('f1-positive'),
      packageId: ids.packageIdF1,
      releaseId: ids.releaseA,
      sha256: DIGEST_A,
      bytes: JAR_A.length,
    }),
  );
  fixture.cases.push({ name: 'single_file_bind', record: positive });
  check(
    fixture,
    'single_file_bind_accepted',
    positive.parsed?.kind === 'ok' &&
      positive.parsed.receipt.store === 'created' &&
      positive.parsed.receipt.sha256 === DIGEST_A &&
      positive.identityOk === true &&
      hardeningOk(positive.hostConfig) &&
      positive.create.binds.some((bind) =>
        bind.endsWith(`/${ids.releaseA}.jar:/inbox/${ids.releaseA}.jar:ro`),
      ),
    {
      parsed: structuralReceipt(positive.parsed),
      binds: positive.create.binds,
      identityOk: positive.identityOk,
      hostConfig: positive.hostConfig,
    },
  );
  const storeLeaf = path.join(roots.state, ids.serverId, 'packages', ids.packageIdF1, `${DIGEST_A}.jar`);
  const stored = fs.existsSync(storeLeaf) ? statIdentity(storeLeaf) : null;
  check(
    fixture,
    'single_file_bind_seals_0400_store_leaf',
    stored !== null &&
      stored.mode === '400' &&
      stored.nlink === '1' &&
      stored.uid === '1000' &&
      sha256Hex(fs.readFileSync(storeLeaf)) === DIGEST_A,
    stored,
  );

  // hardlinked source (nlink 2)
  const hardlinkSource = path.join(roots.root, 'outside-hardlink');
  fs.mkdirSync(hardlinkSource, { recursive: true, mode: 0o755 });
  const hardLeaf = path.join(hardlinkSource, `${ids.releaseB}.jar`);
  fs.copyFileSync(leaf, hardLeaf);
  fs.chmodSync(hardLeaf, 0o440);
  fs.linkSync(hardLeaf, path.join(hardlinkSource, 'alias.jar'));
  const hardRequest = custodyRequest(roots, {
    operationId: uuidFor('f1-hardlink'),
    packageId: uuidFor('package-hardlink'),
    releaseId: ids.releaseB,
    sha256: DIGEST_A,
    bytes: JAR_A.length,
  });
  const hardlink = await runCustody(roots, hardRequest, [
    `${hardLeaf}:/inbox/${ids.releaseB}.jar:ro`,
    `${roots.state}:/state:rw`,
  ]);
  fixture.cases.push({ name: 'hardlink_leaf', record: hardlink });
  check(
    fixture,
    'hardlink_refused_inbox_unsafe',
    hardlink.exitCode === 1 &&
      hardlink.parsed?.reason === 'INBOX_UNSAFE' &&
      !fs.existsSync(path.join(roots.state, ids.serverId, 'packages', hardRequest.packageId)),
    { exitCode: hardlink.exitCode, parsed: hardlink.parsed },
  );

  // symlinked leaf reached through a directory bind
  const symDir = path.join(roots.root, 'inbox-symlink');
  fs.mkdirSync(symDir, { recursive: true, mode: 0o755 });
  fs.symlinkSync(leaf, path.join(symDir, `${ids.releaseC}.jar`));
  const symRequest = custodyRequest(roots, {
    operationId: uuidFor('f1-symlink'),
    packageId: uuidFor('package-symlink'),
    releaseId: ids.releaseC,
    sha256: DIGEST_A,
    bytes: JAR_A.length,
  });
  const symlink = await runCustody(roots, symRequest, [
    `${symDir}:/inbox:ro`,
    `${roots.state}:/state:rw`,
  ]);
  fixture.cases.push({ name: 'symlink_leaf', record: symlink });
  check(
    fixture,
    'symlink_refused_inbox_unsafe',
    symlink.exitCode === 1 &&
      symlink.parsed?.reason === 'INBOX_UNSAFE' &&
      !fs.existsSync(path.join(roots.state, ids.serverId, 'packages', symRequest.packageId)),
    { exitCode: symlink.exitCode, parsed: symlink.parsed },
  );

  // a directory bound at the leaf position
  const dirLeaf = path.join(roots.root, 'dir-leaf-as-jar');
  fs.mkdirSync(dirLeaf, { recursive: true, mode: 0o755 });
  const dirRequest = custodyRequest(roots, {
    operationId: uuidFor('f1-dirleaf'),
    packageId: uuidFor('package-dirleaf'),
    releaseId: uuidFor('release-dirleaf'),
    sha256: DIGEST_A,
    bytes: JAR_A.length,
  });
  const dirBind = await runCustody(roots, dirRequest, [
    `${dirLeaf}:/inbox/${dirRequest.releaseId}.jar:ro`,
    `${roots.state}:/state:rw`,
  ]);
  fixture.cases.push({ name: 'directory_leaf', record: dirBind });
  check(
    fixture,
    'directory_bind_refused_inbox_unsafe',
    dirBind.exitCode === 1 &&
      dirBind.parsed?.reason === 'INBOX_UNSAFE' &&
      !fs.existsSync(path.join(roots.state, ids.serverId, 'packages', dirRequest.packageId)),
    { exitCode: dirBind.exitCode, parsed: dirBind.parsed },
  );

  // observation: directory bind above the leaf (the parent is a mount point).
  // The intake leaf is a direct child of the trusted /inbox root fd, so the
  // parent-NO_XDEV rule (open_beneath_with over a multi-component relative)
  // cannot be reached through the container env contract; the in-process Rust
  // fixture `fs-helper/tests/custody_bind_mount.rs` proves that rule.
  const parentDir = path.join(roots.root, 'inbox-parent');
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const parentLeaf = path.join(parentDir, `${ids.releaseA}.jar`);
  fs.writeFileSync(parentLeaf, JAR_A, { mode: 0o600 });
  fs.chmodSync(parentLeaf, 0o440);
  const parentRequest = custodyRequest(roots, {
    operationId: uuidFor('f1-parent'),
    packageId: uuidFor('package-parent'),
    releaseId: ids.releaseA,
    sha256: DIGEST_A,
    bytes: JAR_A.length,
  });
  const parentMount = await runCustody(roots, parentRequest, [
    `${parentDir}:/inbox:ro`,
    `${roots.state}:/state:rw`,
  ]);
  fixture.observations.parentMountBind = {
    exitCode: parentMount.exitCode,
    parsed: parentMount.parsed?.kind === 'refused' ? parentMount.parsed : parentMount.parsed?.kind ?? null,
    note:
      'a mount above the trusted /inbox root is outside the single-leaf confinement contract; the parent NO_XDEV refusal is proven by the Rust custody_bind_mount fixture',
  };
  check(
    fixture,
    'parent_mount_only_reads_approved_leaf',
    (parentMount.exitCode === 1 && parentMount.parsed?.reason === 'INBOX_UNSAFE') ||
      (parentMount.exitCode === 0 &&
        parentMount.parsed?.kind === 'ok' &&
        parentMount.parsed.receipt.sha256 === DIGEST_A &&
        parentMount.parsed.receipt.bytes === JAR_A.length),
    fixture.observations.parentMountBind,
  );
  return fixture;
};

// ---------------------------------------------------------------------------
// F2 — networkless inspector on real artifacts (real inspector service class)
// ---------------------------------------------------------------------------

const fixtureInspector = async (roots) => {
  const fixture = {
    id: 'F2',
    title: 'networkless inspector on real artifacts',
    cases: [],
    checks: [],
    observations: {},
  };
  const liveBefore = treeSnapshot(roots.liveRoot);
  const cases = [
    { name: 'valid_plugin_jar', bytes: JAR_A, expectOk: true },
    { name: 'missing_descriptor', bytes: buildMissingDescriptorJar(), expectReason: 'DESCRIPTOR_MISSING' },
    { name: 'nested_archive_entry', bytes: buildNestedArchiveJar(), expectReason: 'ZIP_NESTED_ARCHIVE' },
    { name: 'entry_cap', bytes: buildEntryCapJar(), expectReason: 'ZIP_ENTRY_CAP' },
    { name: 'inflate_budget', bytes: buildInflateBudgetJar(), expectReason: 'ZIP_INFLATE_BUDGET' },
  ];
  for (const testCase of cases) {
    const digest = sha256Hex(testCase.bytes);
    const packageId = uuidFor(`package-inspect-${testCase.name}`);
    const slotPath = path.join(roots.state, ids.serverId, 'packages', packageId, `${digest}.jar`);
    writeSealed(slotPath, testCase.bytes, 0o400);
    const target = {
      serverId: ids.serverId,
      operationId: uuidFor(`inspect-${testCase.name}`),
      packageId,
      profile: PAPER_PROFILE,
      slotPath,
      slotBytes: testCase.bytes.length,
      slotSha256: digest,
    };
    const result = await inspectorService.inspectSealedSlot({ target, expectation: EXPECT_A });
    const events = recording.takeEvents();
    const created = events.find((event) => event.op === 'create');
    const inspected = events.find((event) => event.op === 'inspect');
    const caseRecord = {
      name: testCase.name,
      bytes: testCase.bytes.length,
      digest,
      result,
      create: created?.create ?? null,
      inspect: inspected ?? null,
      hostConfig: inspected?.hostConfig ?? null,
      removed: events.some((event) => event.op === 'remove'),
    };
    fixture.cases.push(caseRecord);
    if (testCase.expectOk === true) {
      check(
        fixture,
        'valid_plugin_jar_ok',
        result.ok === true &&
          result.receipt.slotSha256 === digest &&
          result.receipt.slotBytes === testCase.bytes.length &&
          result.receipt.profile === 'paper' &&
          result.receipt.descriptor.kind === 'paper_plugin_yml' &&
          result.receipt.descriptor.loaderIds.includes('gatec-fixture') &&
          result.receipt.zipEntries === 3,
        result.ok === true
          ? { zipEntries: result.receipt.zipEntries, kind: result.receipt.descriptor.kind }
          : result,
      );
      check(
        fixture,
        'inspector_container_identity_and_hardening',
        inspected !== undefined &&
          inspected.image === evidence.image.ref &&
          inspected.running === false &&
          inspected.labels['minepanel.extension-slot'] === digest &&
          inspected.mounts.length === 1 &&
          inspected.mounts[0].destination === '/inspect/artifact.jar' &&
          inspected.mounts[0].rw === false &&
          created.create.binds.length === 1 &&
          created.create.binds[0].endsWith(':ro') &&
          hardeningOk(caseRecord.hostConfig) &&
          caseRecord.removed === true,
        {
          image: inspected?.image ?? null,
          mounts: inspected?.mounts ?? null,
          hostConfig: caseRecord.hostConfig,
          removed: caseRecord.removed,
        },
      );
    } else {
      check(
        fixture,
        `${testCase.name}_refused_artifact_rejected`,
        result.ok === false &&
          result.refusal === 'ARTIFACT_REJECTED' &&
          result.artifactReason === testCase.expectReason &&
          inspector.isKnownExtensionArtifactRejection(result.artifactReason) === true &&
          caseRecord.removed === true &&
          inspected?.running === false,
        result,
      );
    }
  }
  const liveAfter = treeSnapshot(roots.liveRoot);
  check(
    fixture,
    'inspector_never_touches_live_tree',
    liveAfter.digest === liveBefore.digest && liveAfter.entries.length === 0,
    { liveDigest: liveAfter.digest },
  );
  fixture.observations.effectServiceNote =
    'the effect service needs PG plus test-only Nest wiring; its zero-publish on ARTIFACT_REJECTED is asserted by unit and PG16 e2e with a mocked Docker boundary, and this fixture proves the real helper refuses on real bytes and that the shared refusal mapping yields ARTIFACT_REJECTED with the exact reason';
  return fixture;
};

// ---------------------------------------------------------------------------
// F4 — idempotent repeats and tampered/missing store leaf
// ---------------------------------------------------------------------------

const fixtureIdempotencyAndTamper = async (roots) => {
  const fixture = {
    id: 'F4',
    title: 'idempotent repeats and tampered/missing store leaf',
    cases: [],
    checks: [],
    observations: {},
  };
  const liveLeaf = path.join(roots.liveRoot, `mp-${ids.packageId}.jar`);
  const storeLeafA = path.join(roots.state, ids.serverId, 'packages', ids.packageId, `${DIGEST_A}.jar`);
  const storeLeafB = path.join(roots.state, ids.serverId, 'packages', ids.packageId, `${DIGEST_B}.jar`);
  const liveBefore = treeSnapshot(roots.liveRoot);

  const inboxA = path.join(roots.inbox, `${ids.releaseA}.jar`);
  if (!fs.existsSync(inboxA)) inboxLeaf(roots, ids.releaseA, JAR_A);
  const repeatIntake = await runCustody(
    roots,
    custodyRequest(roots, {
      operationId: uuidFor('f4-repeat-intake'),
      releaseId: ids.releaseA,
      sha256: DIGEST_A,
      bytes: JAR_A.length,
    }),
  );
  fixture.cases.push({ name: 'repeat_intake', record: repeatIntake });
  check(
    fixture,
    'repeat_intake_is_idempotent',
    repeatIntake.parsed?.kind === 'ok' &&
      repeatIntake.parsed.receipt.store === 'verified' &&
      repeatIntake.parsed.receipt.sha256 === DIGEST_A,
    structuralReceipt(repeatIntake.parsed),
  );

  const live = statIdentity(liveLeaf);
  const repeatEnable = await runCustody(
    roots,
    publishRequest(roots, {
      operationId: uuidFor('f4-repeat-enable'),
      action: 'enable',
      targetEnabled: true,
      previous: {
        leaf: `mp-${ids.packageId}.jar`,
        inode: live.inode,
        device: live.device,
        bytes: JAR_A.length,
        sha256: DIGEST_A,
      },
      releaseId: ids.releaseA,
      sha256: DIGEST_A,
      bytes: JAR_A.length,
    }),
  );
  fixture.cases.push({ name: 'enable_with_previous', record: repeatEnable });
  check(
    fixture,
    'enable_with_previous_refused_invalid',
    repeatEnable.exitCode === 1 &&
      repeatEnable.parsed?.kind === 'refused' &&
      repeatEnable.parsed.reason === 'INVALID_REQUEST' &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_A,
    { exitCode: repeatEnable.exitCode, parsed: repeatEnable.parsed },
  );
  const repeatUpdate = await runCustody(
    roots,
    publishRequest(roots, {
      operationId: uuidFor('f4-repeat-update'),
      action: 'update',
      targetEnabled: true,
      previous: {
        leaf: `mp-${ids.packageId}.jar`,
        inode: live.inode,
        device: live.device,
        bytes: JAR_A.length,
        sha256: DIGEST_A,
      },
      releaseId: ids.releaseA,
      sha256: DIGEST_A,
      bytes: JAR_A.length,
    }),
  );
  fixture.cases.push({ name: 'repeat_update', record: repeatUpdate });
  check(
    fixture,
    'repeat_update_same_digest_succeeds',
    repeatUpdate.parsed?.kind === 'ok' &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_A &&
      fs.readdirSync(roots.liveRoot).length === 1 &&
      statIdentity(liveLeaf).mode === '400' &&
      !fs.existsSync(path.join(roots.liveRoot, '.minepanel-tmp')),
    { parsed: structuralReceipt(repeatUpdate.parsed) },
  );

  const liveAfterRepeat = statIdentity(liveLeaf);
  const expected = [{ leaf: `mp-${ids.packageId}.jar`, sha256: DIGEST_A, bytes: JAR_A.length }];
  const prestartFirst = await runPrestart(roots, expected, 'f4-a');
  const prestartSecond = await runPrestart(roots, expected, 'f4-b');
  fixture.cases.push({ name: 'repeat_prestart', record: prestartSecond });
  check(
    fixture,
    'repeat_prestart_identical_receipt',
    prestartFirst.parsed?.kind === 'ok' &&
      prestartSecond.parsed?.kind === 'ok' &&
      JSON.stringify(prestartFirst.parsed.receipt) === JSON.stringify(prestartSecond.parsed.receipt),
    {
      first: prestartFirst.parsed?.kind === 'ok' ? prestartFirst.parsed.receipt : prestartFirst.parsed,
      second: prestartSecond.parsed?.kind === 'ok' ? prestartSecond.parsed.receipt : prestartSecond.parsed,
    },
  );

  // tampered store leaf: same length, flipped byte -> refuse, zero publish
  const originalB = fs.readFileSync(storeLeafB);
  fs.chmodSync(storeLeafB, 0o600);
  const tampered = Buffer.from(originalB);
  tampered[0] = tampered[0] ^ 0xff;
  fs.writeFileSync(storeLeafB, tampered);
  fs.chmodSync(storeLeafB, 0o400);
  const tamperOp = uuidFor('f4-tamper');
  const tamper = await runCustody(
    roots,
    publishRequest(roots, {
      operationId: tamperOp,
      action: 'rollback',
      targetEnabled: true,
      previous: {
        leaf: `mp-${ids.packageId}.jar`,
        inode: liveAfterRepeat.inode,
        device: liveAfterRepeat.device,
        bytes: JAR_A.length,
        sha256: DIGEST_A,
      },
      releaseId: ids.releaseB,
      sha256: DIGEST_B,
      bytes: JAR_B.length,
    }),
  );
  fixture.cases.push({ name: 'tampered_store_leaf', record: tamper });
  const liveAfterTamper = treeSnapshot(roots.liveRoot);
  check(
    fixture,
    'tampered_store_leaf_refused_zero_publish',
    tamper.exitCode === 1 &&
      tamper.parsed?.kind === 'refused' &&
      tamper.parsed.reason === 'STORE_HASH_MISMATCH' &&
      liveAfterTamper.digest === liveBefore.digest &&
      !fs.existsSync(path.join(roots.state, ids.serverId, 'ops', tamperOp, 'journal.json')) &&
      !fs.existsSync(path.join(roots.liveRoot, '.minepanel-tmp')),
    {
      exitCode: tamper.exitCode,
      parsed: tamper.parsed,
      liveUnchanged: liveAfterTamper.digest === liveBefore.digest,
    },
  );

  // restore the exact bytes and prove the same transition now publishes
  fs.chmodSync(storeLeafB, 0o600);
  fs.writeFileSync(storeLeafB, originalB);
  fs.chmodSync(storeLeafB, 0o400);
  const retry = await runCustody(
    roots,
    publishRequest(roots, {
      operationId: uuidFor('f4-tamper-retry'),
      action: 'rollback',
      targetEnabled: true,
      previous: {
        leaf: `mp-${ids.packageId}.jar`,
        inode: liveAfterRepeat.inode,
        device: liveAfterRepeat.device,
        bytes: JAR_A.length,
        sha256: DIGEST_A,
      },
      releaseId: ids.releaseB,
      sha256: DIGEST_B,
      bytes: JAR_B.length,
    }),
  );
  fixture.cases.push({ name: 'restored_store_leaf_retry', record: retry });
  check(
    fixture,
    'restored_store_leaf_publishes',
    retry.parsed?.kind === 'ok' && sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_B,
    structuralReceipt(retry.parsed),
  );

  // missing store leaf -> refuse, zero publish
  const liveNow = statIdentity(liveLeaf);
  const savedA = fs.readFileSync(storeLeafA);
  fs.rmSync(storeLeafA);
  const missingOp = uuidFor('f4-missing');
  const missing = await runCustody(
    roots,
    publishRequest(roots, {
      operationId: missingOp,
      action: 'rollback',
      targetEnabled: true,
      previous: {
        leaf: `mp-${ids.packageId}.jar`,
        inode: liveNow.inode,
        device: liveNow.device,
        bytes: JAR_B.length,
        sha256: DIGEST_B,
      },
      releaseId: ids.releaseA,
      sha256: DIGEST_A,
      bytes: JAR_A.length,
    }),
  );
  fixture.cases.push({ name: 'missing_store_leaf', record: missing });
  check(
    fixture,
    'missing_store_leaf_refused_zero_publish',
    missing.exitCode === 1 &&
      missing.parsed?.kind === 'refused' &&
      missing.parsed.reason === 'STORE_MISSING' &&
      sha256Hex(fs.readFileSync(liveLeaf)) === DIGEST_B &&
      treeSnapshot(roots.liveRoot).entries.length === 1,
    { exitCode: missing.exitCode, parsed: missing.parsed },
  );
  writeSealed(storeLeafA, savedA, 0o400);
  fixture.liveTree = treeSnapshot(roots.liveRoot);
  return fixture;
};

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const imageInfo = await dockerode.getImage(IMAGE_TAG).inspect();
const imageRef = `${IMAGE_TAG}@${imageInfo.Id}`;
evidence.image = {
  tag: IMAGE_TAG,
  ref: imageRef,
  id: imageInfo.Id,
  builtFrom: 'fs-helper/Dockerfile',
  platform: `${imageInfo.Os}/${imageInfo.Architecture}`,
  sizeBytes: imageInfo.Size,
};
const dockerInfo = await dockerode.info();
evidence.host = {
  hostname: os.hostname(),
  uid: process.getuid(),
  dockerVersion: dockerInfo.ServerVersion,
  cgroupVersion: dockerInfo.CgroupVersion,
  memoryLimitSupported: dockerInfo.MemoryLimit === true,
  swapLimitSupported: dockerInfo.SwapLimit === true,
  platform: `${dockerInfo.OperatingSystem}/${dockerInfo.Architecture}`,
};

const inspectorService = new ExtensionsInspectorService(
  { enabled: true, writesRequested: true, writesEnabled: true, controlDir: null, warnings: [] },
  new ConfigService({
    EXTENSIONS_INSPECTOR_IMAGE: imageRef,
    SERVER_EXTENSIONS_STATE_DIR: '/tmp',
  }),
  recording,
);

const rootsOne = makeRoots('pass1');
const fixtures = [];
try {
  fixtures.push(await fixtureCustodyIntake(rootsOne));
  fixtures.push(await fixtureInspector(rootsOne));
  const passOne = await runPipeline('pass1', rootsOne, fixtures);
  const rootsTwo = makeRoots('pass2');
  try {
    const passTwo = await runPipeline('pass2', rootsTwo, fixtures);
    const normalize = (fixture) =>
      fixture.steps.map((entry) => {
        let normalized = null;
        if (entry.parsed !== undefined) {
          normalized = structuralReceipt(entry.parsed);
        } else if (entry.result !== undefined) {
          if (entry.result.ok === true) {
            const receipt = { ...entry.result.receipt };
            delete receipt.operationId;
            normalized = { ok: true, receipt };
          } else {
            normalized = entry.result;
          }
        }
        return {
          name: entry.name,
          exitCode: entry.exitCode === undefined ? null : entry.exitCode,
          normalized,
        };
      });
    const first = normalize(passOne);
    const second = normalize(passTwo);
    const repeatFixture = {
      id: 'F5',
      title: 'second full run of the same sequence (cross-pass idempotency)',
      checks: [],
      observations: {
        steps: first.length,
        first: first.map((entry) => `${entry.name}:${entry.exitCode}`),
        second: second.map((entry) => `${entry.name}:${entry.exitCode}`),
      },
    };
    check(
      repeatFixture,
      'second_pass_matches_first_pass',
      first.length === second.length && JSON.stringify(first) === JSON.stringify(second),
      { first: first.length, second: second.length },
    );
    fixtures.push(repeatFixture);
    fixtures.push(await fixtureIdempotencyAndTamper(rootsTwo));
  } finally {
    const removed = (() => {
      fs.rmSync(rootsTwo.root, { recursive: true, force: true });
      return !fs.existsSync(rootsTwo.root);
    })();
    evidence.cleanup.secondRoot = { path: rootsTwo.root, removed };
    if (!removed) fail('cleanup', 'second root not removed');
  }
} catch (error) {
  fail('harness', error instanceof Error ? `${error.name}: ${error.message}` : 'unknown_error');
} finally {
  fs.rmSync(rootsOne.root, { recursive: true, force: true });
  const remaining = await dockerode
    .listContainers({ all: true })
    .then((list) =>
      list
        .map((entry) => entry.Names)
        .flat()
        .filter((name) => /minepanel-ext|gatec/.test(name)),
    )
    .catch(() => []);
  evidence.cleanup.firstRoot = { path: rootsOne.root, removed: !fs.existsSync(rootsOne.root) };
  evidence.cleanup.containersRemaining = remaining;
  if (remaining.length > 0) fail('cleanup', `containers left behind: ${remaining.join(',')}`);
  if (fs.existsSync(rootsOne.root)) fail('cleanup', 'first root not removed');
}

evidence.fixtures = fixtures;
evidence.ok = failures.length === 0;
evidence.finishedAt = new Date().toISOString();
if (outPath) {
  fs.writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
}
for (const fixture of fixtures) {
  const okChecks = fixture.checks.filter((entry) => entry.ok === true).length;
  process.stdout.write(
    `${fixture.id} ${fixture.title}: checks ${okChecks}/${fixture.checks.length}${okChecks === fixture.checks.length ? '' : ' FAILED'}\n`,
  );
}
process.stdout.write(
  `image=${evidence.image.ref} platform=${evidence.image.platform} memoryLimitSupported=${evidence.host.memoryLimitSupported} fixtures=${fixtures.length} failures=${failures.length}\n`,
);
for (const failure of failures) {
  process.stderr.write(`FAIL ${failure.label}: ${failure.message}\n`);
}
process.exit(evidence.ok ? 0 : 1);
