import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Dockerode from 'dockerode';
import postgres from 'postgres';
import { stopSmokeChild } from './stop-smoke-child.mjs';

// Mirrors RCON_BOOT_BARRIER_MIN_MS (10s transport budget + 10s cooldown) from
// src/servers/rcon-admission.service.ts; the smoke inserts its server row via
// SQL, so it is not covered by the API's post-boot provision mark.
const BOOT_BARRIER_MS = 20_000;
// Extra safety margin after the observed first healthy /health response.
const BOOT_BARRIER_MARGIN_MS = 500;

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minepanel-backup-smoke-'));
if (!path.isAbsolute(root) || !path.basename(root).startsWith('minepanel-backup-smoke-')) {
  throw new Error('unsafe backup-smoke root');
}
const helperImage = process.env.FS_HELPER_IMAGE ?? 'minepanel-fs-helper:backup-smoke';
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required for backup smoke');
const port = Number(process.env.BACKUP_SMOKE_PORT ?? 3100);
const networkName = `minepanel-backup-smoke-${process.pid}`;
const token = crypto.randomBytes(32).toString('hex');
const quota = '5000000';
const dataRoot = path.join(root, 'data');
const probeRoot = path.join(root, 'probe');
const backupRoot = path.join(root, 'backups');
const tokenFile = path.join(root, 'token');
const docker = new Dockerode({ socketPath: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock' });
let helper;
let backend;
let network;
let sql;
let serverId;
let backupId;
let adminId;
let backendLogs = '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 200)}`));
    });
  });

const waitFor = async (check, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const helperFetch = async (route, init = {}) => {
  const networkInfo = await helper.inspect();
  const ip = networkInfo.NetworkSettings.Networks[networkName]?.IPAddress;
  if (!ip) throw new Error('helper bridge address missing');
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  const response = await fetch(`http://${ip}:8091${route}`, { ...init, headers });
  return response;
};

const backendFetch = async (method, route, body, cookie, setupToken, extraHeaders = {}) => {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (cookie) headers.set('cookie', cookie);
  if (setupToken) headers.set('x-setup-token', setupToken);
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  const request = { method, headers };
  if (body !== undefined) request.body = JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${route}`, request);
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {}
  }
  return { response, body: parsed, text };
};

const waitBackend = () =>
  waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/info`);
      return response.status === 200;
    } catch {
      return false;
    }
  }, 120_000, 'backend HTTP');

// Anchor the boot-barrier wait to the first healthy /health response. The
// barrier starts at backend boot (before module init and listen), so 20s after
// a healthy /health is always past it, even on a cold/slow runner. Backoff is
// bounded so the /health route is never hammered into the 10/min throttler.
const waitHealthyBackend = async (timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs;
  let delay = 250;
  let lastStatus = 'unreachable';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      await response.arrayBuffer();
      lastStatus = `HTTP ${response.status}`;
      if (response.status === 200) return Date.now();
    } catch {}
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, 8_000);
  }
  console.error(backendLogs.slice(-2000));
  throw new Error(`backend /health never became healthy (last ${lastStatus})`);
};

const startBackend = (helperUrl, quotaValue = quota) => {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'backup-smoke-jwt-secret-long-enough-value',
    JWT_EXPIRES_IN: '15m',
    JWT_REFRESH_EXPIRES_IN: '7d',
    ENCRYPTION_KEY: '0'.repeat(64),
    CORS_ORIGIN: `http://127.0.0.1:${port}`,
    SETUP_TOKEN: 'backup-smoke-setup-token',
    REQUIRE_ADMIN_APPROVAL: 'false',
    DOCKER_SOCKET: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
    DOCKER_NETWORK: networkName,
    MC_DATA_PATH: dataRoot,
    MC_DATA_BIND_SOURCE: dataRoot,
    MIN_FREE_DISK_MB: '1',
    PORT: String(port),
    SERVER_FILESYSTEM_ENABLED: 'true',
    FS_HELPER_URL: helperUrl,
    FS_HELPER_TOKEN_FILE: tokenFile,
    FS_BACKUP_QUOTA_BYTES: quotaValue,
  };
  delete env.MIGRATION_DATABASE_URL;
  backend = spawn('bun', ['dist/src/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (chunk) => {
    backendLogs += chunk.toString();
  });
  backend.stderr.on('data', (chunk) => {
    backendLogs += chunk.toString();
  });
};

const stopBackend = async (options = {}) => {
  const child = backend;
  backend = undefined;
  if (!child) return;
  const startedAt = Date.now();
  const result = await stopSmokeChild(child, options);
  console.log(
    `backup smoke backend stopped elapsedMs=${Date.now() - startedAt} escalated=${result.escalated} exitCode=${result.exitCode} signal=${result.signal}`,
  );
  if (result.escalated) {
    console.warn('backup smoke backend required SIGKILL during stop');
  }
};

try {
  try {
    await docker.getImage(helperImage).inspect();
  } catch {
    await run('docker', ['build', '-f', 'fs-helper/Dockerfile', '-t', helperImage, '.']);
  }
  await fs.mkdir(dataRoot, { recursive: true, mode: 0o755 });
  await fs.mkdir(probeRoot, { recursive: true });
  await fs.mkdir(backupRoot, { recursive: true });
  // mkdtemp is 0700 and mkdir honours the runner umask; the helper runs as
  // uid 1000 and must be able to write the probe and backup projections
  await fs.chmod(probeRoot, 0o777);
  await fs.chmod(backupRoot, 0o777);
  // Scratch-only projection readable by helper uid 1000 on CI runners with a different host uid.
  await fs.writeFile(tokenFile, `${token}\n`, { mode: 0o644 });

  network = await docker.createNetwork({ Name: networkName, Driver: 'bridge', Internal: true });
  helper = await docker.createContainer({
    Image: helperImage,
    User: '1000:1000',
    Env: [
      'FS_HELPER_BIND=0.0.0.0:8091',
      'FS_HELPER_SECRET_FILE=/run/secrets/fs-helper-token',
      'FS_DATA_ROOT=/data',
      'FS_PROBE_ROOT=/probe',
      'FS_BACKUP_ROOT=/backups',
      `FS_BACKUP_QUOTA_BYTES=${quota}`,
      'MIN_FREE_DISK_MB=0',
    ],
    HostConfig: {
      Binds: [
        `${dataRoot}:/data:ro`,
        `${probeRoot}:/probe:rw`,
        `${backupRoot}:/backups:rw`,
        `${tokenFile}:/run/secrets/fs-helper-token:ro`,
      ],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
      Memory: 256 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 64,
      NetworkMode: networkName,
      AutoRemove: false,
    },
    NetworkingConfig: { EndpointsConfig: { [networkName]: {} } },
  });
  await helper.start();
  const helperInspect = await helper.inspect();
  if (Object.keys(helperInspect.HostConfig?.PortBindings ?? {}).length !== 0) {
    throw new Error('helper has published ports');
  }
  if (Object.keys(helperInspect.NetworkSettings?.Networks ?? {}).join(',') !== networkName) {
    throw new Error('helper network membership is not isolated');
  }
  if (helperInspect.Config?.Privileged === true) throw new Error('helper is privileged');
  const mounts = new Map((helperInspect.Mounts ?? []).map((mount) => [mount.Destination, mount.RW]));
  if (mounts.get('/data') !== false || mounts.get('/probe') !== true || mounts.get('/backups') !== true) {
    throw new Error('helper mount modes are wrong');
  }
  try {
    await waitFor(async () => {
      try {
        const response = await helperFetch('/healthz');
        return response.status === 200;
      } catch {
        return false;
      }
    }, 60_000, 'helper readiness');
  } catch (error) {
    const state = await helper.inspect().then((info) => info.State).catch(() => null);
    const logs = await helper
      .logs({ stdout: true, stderr: true })
      .then((buffer) => buffer.toString('utf8'))
      .catch(() => '');
    console.error(`helper readiness failed: ${JSON.stringify(state)}`);
    console.error(logs.slice(-4000));
    throw error;
  }

  sql = postgres(databaseUrl, { max: 1 });
  const helperInfo = await helper.inspect();
  const helperIp = helperInfo.NetworkSettings.Networks[networkName]?.IPAddress;
  if (!helperIp) throw new Error('helper bridge address missing');
  const helperUrl = `http://${helperIp}:8091`;
  startBackend(helperUrl);
  try {
    await waitBackend();
  } catch (error) {
    console.error(backendLogs.slice(-3000));
    throw error;
  }
  const healthReadyAt = await waitHealthyBackend();
  const bootBarrierReadyAt = healthReadyAt + BOOT_BARRIER_MS + BOOT_BARRIER_MARGIN_MS;
  const setup = await backendFetch('POST', '/api/setup/init', {
    email: 'backup-smoke@example.com',
    username: 'backupsmoke',
    password: 'BackupSmoke123!',
  }, undefined, 'backup-smoke-setup-token');
  if (setup.response.status !== 201 && setup.response.status !== 409) {
    throw new Error(`setup failed ${setup.response.status}`);
  }
  const identities =
    setup.response.status === 201
      ? [['backupsmoke', 'BackupSmoke123!']]
      : [
          ['backupsmoke', 'BackupSmoke123!'],
          ['trustedlifecycle', 'TrustedPass123!'],
        ];
  let login;
  let cookie = '';
  for (const [identifier, password] of identities) {
    login = await backendFetch('POST', '/api/auth/login', { identifier, password });
    cookie = (login.response.headers.getSetCookie?.() ?? []).map((value) => value.split(';', 1)[0]).join('; ');
    if (cookie) break;
  }
  if (!cookie) throw new Error('login did not issue cookies');
  adminId = login?.body?.id;
  if (typeof adminId !== 'string') throw new Error('login did not return admin id');

  const info = await backendFetch('GET', '/api/info', undefined, undefined);
  if (info.body?.capabilities?.servers?.backups !== true) {
    throw new Error('backups capability is not true');
  }

  serverId = crypto.randomUUID();
  await sql`
    INSERT INTO servers (id, name, provider, version, port, status, owner_id)
    VALUES (${serverId}, 'backup-smoke-stopped', 'PAPER', '1.21.1', 25591, 'STOPPED', ${adminId})
  `;
  const serverDir = path.join(dataRoot, serverId);
  await fs.mkdir(path.join(serverDir, 'world'), { recursive: true });
  await fs.mkdir(path.join(serverDir, 'backups'), { recursive: true });
  await fs.mkdir(path.join(serverDir, 'cache'), { recursive: true });
  await fs.writeFile(path.join(serverDir, 'world', 'level.dat'), 'backup-smoke-level\n');
  await fs.writeFile(path.join(serverDir, 'server.properties'), 'secret=true\n');
  await fs.writeFile(path.join(serverDir, 'backups', 'old.zip'), 'old\n');
  await fs.writeFile(path.join(serverDir, 'cache', 'item'), 'cache\n');

  const key = crypto.randomUUID();
  // Backend boot barrier refuses backup state changes for the first 20s after
  // process start; the SQL-inserted server row is not covered by the API's
  // provision mark. The wait is anchored to the first healthy /health response
  // (always >= backend boot) rather than a fixed spawn offset, with a bounded
  // 503 backoff fallback instead of weakening the barrier or hammering the
  // throttled API.
  if (Date.now() < bootBarrierReadyAt) {
    await sleep(bootBarrierReadyAt - Date.now());
  }
  let created;
  const barrierRetryDelays = [1_000, 2_000, 4_000];
  for (let attempt = 0; ; attempt += 1) {
    created = await backendFetch('POST', `/api/servers/${serverId}/backups`, {}, cookie, undefined, {
      'Idempotency-Key': key,
    });
    if (created.response.status !== 503 || attempt >= barrierRetryDelays.length) break;
    await sleep(barrierRetryDelays[attempt]);
  }
  if (created.response.status !== 202) {
    console.error(backendLogs.slice(-2000));
    throw new Error(`backup create ${created.response.status} ${created.text}`);
  }
  backupId = created.body?.backupId;
  if (typeof backupId !== 'string') throw new Error('backup id missing');
  let detail;
  await waitFor(async () => {
    detail = await backendFetch('GET', `/api/servers/${serverId}/backups/${backupId}`, undefined, cookie);
    return detail.body?.status === 'SUCCEEDED' || detail.body?.status === 'FAILED';
  }, 120_000, 'backup terminal state');
  if (detail.body?.status !== 'SUCCEEDED') throw new Error('backup did not succeed');

  const finalDir = path.join(backupRoot, 'v1', serverId, backupId);
  // the helper owns its artifacts (0700/0600); a throwaway root container makes
  // the scratch copy readable for independent hash/listing verification
  await run('docker', [
    'run',
    '--rm',
    '-v',
    `${backupRoot}:/b`,
    'alpine:3.20',
    'sh',
    '-c',
    'chmod -R a+rX /b',
  ]);
  const archive = await fs.readFile(path.join(finalDir, 'archive.tar.gz'));
  const manifest = await fs.readFile(path.join(finalDir, 'manifest.json'));
  const archiveSha = crypto.createHash('sha256').update(archive).digest('hex');
  const manifestSha = crypto.createHash('sha256').update(manifest).digest('hex');
  const manifestBody = JSON.parse(manifest.toString('utf8'));
  if (manifestBody.sha256 !== archiveSha || manifestBody.backupId !== backupId) {
    throw new Error(`archive/manifest digest mismatch (${manifestSha})`);
  }
  const listing = await run('tar', ['-tzf', path.join(finalDir, 'archive.tar.gz')]);
  if (!listing.includes('world/level.dat')) throw new Error('world file missing from archive');
  for (const excluded of ['server.properties', 'backups/', 'cache/']) {
    if (listing.split('\n').some((line) => line === excluded || line.endsWith(`/${excluded}`))) {
      throw new Error(`excluded path present: ${excluded}`);
    }
  }

  const downloadRoute = `http://127.0.0.1:${port}/api/servers/${serverId}/backups/${backupId}/download`;
  let downloadResponse;
  let downloadBytes;
  await waitFor(async () => {
    const response = await fetch(downloadRoute, {
      headers: { cookie, 'cache-control': 'no-store' },
    });
    if (response.status === 202) {
      await response.arrayBuffer();
      return false;
    }
    downloadResponse = response;
    downloadBytes = Buffer.from(await response.arrayBuffer());
    return true;
  }, 120_000, 'verified download');
  if (downloadResponse?.status !== 200) {
    throw new Error(`download ${downloadResponse?.status}: ${downloadBytes?.toString('utf8').slice(0, 300)}`);
  }
  if (downloadResponse.headers.get('x-archive-sha256') !== archiveSha) {
    throw new Error('download archive digest header mismatch');
  }
  if (downloadResponse.headers.get('content-length') !== String(archive.length)) {
    throw new Error('download content-length mismatch');
  }
  if (!downloadBytes.equals(archive)) throw new Error('download body differs from the archived file');
  if (downloadResponse.headers.get('accept-ranges') !== 'none') {
    throw new Error('download advertises range support');
  }
  const ranged = await fetch(downloadRoute, {
    headers: { cookie, range: 'bytes=0-1' },
  });
  await ranged.arrayBuffer();
  if (ranged.status !== 416) throw new Error(`range request was ${ranged.status}`);
  const head = await fetch(downloadRoute, { method: 'HEAD', headers: { cookie } });
  await head.arrayBuffer();
  if (head.status !== 405) throw new Error(`HEAD was ${head.status}`);

  const replay = await backendFetch('POST', `/api/servers/${serverId}/backups`, {}, cookie, undefined, {
    'Idempotency-Key': key,
  });
  if (replay.response.status !== 202 || replay.body?.backupId !== backupId) {
    throw new Error('idempotent replay failed');
  }

  await helper.stop();
  const metadata = await backendFetch('GET', `/api/servers/${serverId}/backups/${backupId}`, undefined, cookie);
  if (metadata.response.status !== 200) throw new Error('metadata unreadable with helper down');
  const unavailable = await backendFetch('POST', `/api/servers/${serverId}/backups`, {}, cookie, undefined, {
    'Idempotency-Key': crypto.randomUUID(),
  });
  if (unavailable.response.status !== 503) throw new Error('helper-down create was not 503');
  await helper.start();

  await sql`DELETE FROM server_backups WHERE server_id = ${serverId} AND status IN ('PENDING','RUNNING','AMBIGUOUS')`;
  await sql`
    INSERT INTO server_backups
      (id, server_id, actor_id, idempotency_key, minecraft_version_at_claim, archive_budget_bytes, status, deadline_at)
    VALUES
      (${crypto.randomUUID()}, ${serverId}, ${adminId}, ${crypto.randomUUID()}, '1.21.1', 1000, 'RUNNING', now() + interval '30 minutes')
  `;
  const blockedStart = await backendFetch('POST', `/api/servers/${serverId}/start`, undefined, cookie);
  if (blockedStart.response.status !== 409) throw new Error('lifecycle start was not fenced');
  const blockedDelete = await backendFetch('DELETE', `/api/servers/${serverId}`, undefined, cookie);
  if (blockedDelete.response.status !== 409) throw new Error('lifecycle delete was not fenced');

  await helper.stop();
  await helper.remove({ force: true });
  helper = await docker.createContainer({
    Image: helperImage,
    User: '1000:1000',
    Env: [
      'FS_HELPER_BIND=0.0.0.0:8091',
      'FS_HELPER_SECRET_FILE=/run/secrets/fs-helper-token',
      'FS_DATA_ROOT=/data',
      'FS_PROBE_ROOT=/probe',
      'FS_BACKUP_ROOT=/backups',
      'FS_BACKUP_QUOTA_BYTES=1',
      'MIN_FREE_DISK_MB=0',
    ],
    HostConfig: {
      Binds: [
        `${dataRoot}:/data:ro`,
        `${probeRoot}:/probe:rw`,
        `${backupRoot}:/backups:rw`,
        `${tokenFile}:/run/secrets/fs-helper-token:ro`,
      ],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
      Memory: 256 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 64,
      NetworkMode: networkName,
      AutoRemove: false,
    },
    NetworkingConfig: { EndpointsConfig: { [networkName]: {} } },
  });
  await helper.start();
  await waitFor(async () => {
    try {
      return (await helperFetch('/healthz')).status === 200;
    } catch {
      return false;
    }
  }, 60_000, 'low-quota helper readiness');
  const lowHelperNetwork = await helper.inspect();
  const lowHelperIp = lowHelperNetwork.NetworkSettings.Networks[networkName]?.IPAddress;
  if (!lowHelperIp) throw new Error('low-quota helper address missing');
  await stopBackend({ graceMs: 1_000 });
  startBackend(`http://${lowHelperIp}:8091`, '1');
  await waitBackend();
  const quotaKey = crypto.randomUUID();
  const quotaResponse = await backendFetch('POST', `/api/servers/${serverId}/backups`, {}, cookie, undefined, {
    'Idempotency-Key': quotaKey,
  });
  if (quotaResponse.response.status !== 422) {
    throw new Error(`quota refusal was ${quotaResponse.response.status}`);
  }

  const crashBackupId = crypto.randomUUID();
  await sql`DELETE FROM server_backups WHERE server_id = ${serverId} AND status IN ('PENDING','RUNNING','AMBIGUOUS')`;
  await sql`
    INSERT INTO server_backups
      (id, server_id, actor_id, idempotency_key, minecraft_version_at_claim, archive_budget_bytes, status, deadline_at)
    VALUES
      (${crashBackupId}, ${serverId}, ${adminId}, ${crypto.randomUUID()}, '1.21.1', 1000, 'RUNNING', now() + interval '30 minutes')
  `;
  // Deliberate crash simulation: bounded 1s SIGTERM grace then SIGKILL (no
  // live RCON sessions exist in this SQL-seeded, stopped-server smoke).
  await stopBackend({ graceMs: 1_000 });
  startBackend(helperUrl);
  await waitBackend();
  const recovered = await backendFetch('GET', `/api/servers/${serverId}/backups/${crashBackupId}`, undefined, cookie);
  if (recovered.body?.status !== 'AMBIGUOUS') throw new Error('crash row was not marked AMBIGUOUS');

  console.log(`backup smoke passed (${backupId}, archive ${archiveSha})`);
} finally {
  try {
    await stopBackend();
  } catch (error) {
    console.warn(`backup smoke backend teardown failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (helper) {
    try {
      await helper.stop();
    } catch {}
    try {
      await helper.remove({ force: true });
    } catch {}
  }
  if (network) {
    try {
      await network.remove();
    } catch {}
  }
  if (sql) {
    try {
      if (serverId) {
        await sql`DELETE FROM server_backups WHERE server_id = ${serverId}`;
        await sql`DELETE FROM servers WHERE id = ${serverId}`;
      }
      await sql.end({ timeout: 5 });
    } catch {}
  }
  try {
    await fs.rm(root, { recursive: true, force: true });
  } catch {
    // helper-created directories are owned by uid 1000; use a throwaway root
    // container to make the scratch tree removable, then never fail the run on
    // cleanup alone
    try {
      await run('docker', [
        'run',
        '--rm',
        '-v',
        `${root}:/cleanup`,
        'alpine:3.20',
        'sh',
        '-c',
        'chmod -R 0777 /cleanup',
      ]);
    } catch {}
    try {
      await fs.rm(root, { recursive: true, force: true });
    } catch (error) {
      console.warn(`cleanup left ${root}: ${error.message}`);
    }
  }
}
