import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Dockerode from 'dockerode';
import postgres from 'postgres';

const image =
  process.env.MINECRAFT_IMAGE ??
  'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4';
const port = Number(process.env.MINEPANEL_PORT ?? 3000);
const configuredReadyTimeoutMs = Number(process.env.MC_READY_TIMEOUT_MS ?? 600_000);
// Slow CI runners can take longer than the old 5 minute readiness wait.
const minecraftReadyTimeoutMs =
  Number.isFinite(configuredReadyTimeoutMs) && configuredReadyTimeoutMs > 0
    ? Math.floor(configuredReadyTimeoutMs)
    : 600_000;
const minecraftPort = 25575;
const networkName = `minepanel-lifecycle-${process.pid}`;
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgresql://minepanel:minepanel@127.0.0.1:5432/minepanel';
const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'minepanel-lifecycle-'));

if (!path.isAbsolute(dataRoot) || !path.basename(dataRoot).startsWith('minepanel-lifecycle-')) {
  throw new Error('Refusing to use an unsafe lifecycle data root');
}
if (image.includes(':latest') || !image.includes('@sha256:')) {
  throw new Error('Trusted lifecycle requires an immutable Minecraft image');
}

const docker = new Dockerode({ socketPath: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock' });
let child;
let network;
let containerId;
let serverId;
let sql;
let backendLogs = '';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const requestJson = async (method, route, body, cookie, setupToken, requestId) => {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (cookie !== undefined) headers.set('cookie', cookie);
  if (setupToken !== undefined) headers.set('x-setup-token', setupToken);
  if (requestId !== undefined) headers.set('x-request-id', requestId);
  const request = { method, headers };
  if (body !== undefined) request.body = JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${route}`, request);
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, body: parsed, response, text };
};

const fetchJson = async (method, route, body, cookie, setupToken, requestId) => {
  const result = await requestJson(method, route, body, cookie, setupToken, requestId);
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`${method} ${route} failed: ${result.status} ${result.text}`);
  }
  return { body: result.body, response: result.response };
};

const assertNoStore = (response, label) => {
  if (response.headers.get('cache-control') !== 'no-store') {
    throw new Error(`${label} response is missing Cache-Control: no-store`);
  }
};

const waitFor = async (check, timeoutMs, description) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ${description}`);
};

const cookieHeader = (response) => {
  const cookies = response.headers.getSetCookie?.() ?? [];
  return cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ');
};

const isMinecraftReady = async (container, sinceSeconds) => {
  try {
    const info = await container.inspect();
    if (info.State?.Running !== true) return false;
    if (info.State?.Health?.Status === 'healthy' && sinceSeconds === undefined) return true;
    const logOptions = { stderr: true, stdout: true, tail: 200 };
    if (sinceSeconds !== undefined) {
      logOptions.since = sinceSeconds;
    }
    const logs = await container.logs(logOptions);
    return /Done \(/u.test(logs.toString());
  } catch {
    return false;
  }
};

const sanitizeLogText = (text) =>
  Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code === 9 || code === 10 || code === 13 || code >= 32 ? character : ' ';
  }).join('');

const logMinecraftReadinessDiagnostics = async (container, description) => {
  console.error(`trusted Minecraft readiness diagnostics (${description})`);
  try {
    const info = await container.inspect();
    const state = info.State ?? {};
    console.error(
      `trusted Minecraft inspect summary: ${JSON.stringify({
        id: info.Id,
        name: info.Name,
        status: state.Status ?? null,
        running: state.Running ?? null,
        paused: state.Paused ?? null,
        restarting: state.Restarting ?? null,
        oomKilled: state.OOMKilled ?? null,
        dead: state.Dead ?? null,
        exitCode: state.ExitCode ?? null,
        error: state.Error ?? null,
        health: state.Health?.Status ?? null,
        restartCount: info.RestartCount ?? null,
        image: info.Config?.Image ?? null,
        user: info.Config?.User ?? null,
        memory: info.HostConfig?.Memory ?? null,
        nanoCpus: info.HostConfig?.NanoCpus ?? null,
        pidsLimit: info.HostConfig?.PidsLimit ?? null,
        networkMode: info.HostConfig?.NetworkMode ?? null,
        startedAt: state.StartedAt ?? null,
        finishedAt: state.FinishedAt ?? null,
      })}`,
    );
    const logs = await container.logs({
      stderr: true,
      stdout: true,
      tail: 100,
      timestamps: true,
    });
    console.error(
      `trusted Minecraft last 100 log lines:\n${sanitizeLogText(logs.toString('utf8'))}`,
    );
  } catch (error) {
    console.error(`trusted Minecraft readiness diagnostics failed: ${error?.message ?? error}`);
  }
};

const waitForMinecraftReady = async (container, sinceSeconds, description) => {
  try {
    await waitFor(
      () => isMinecraftReady(container, sinceSeconds),
      minecraftReadyTimeoutMs,
      description,
    );
  } catch (error) {
    await logMinecraftReadinessDiagnostics(container, description);
    throw error;
  }
};

const assertDockerConfig = async (container, expectedDataDir) => {
  const info = await container.inspect();
  if (info.Config?.Image !== image) throw new Error('Managed container image identity changed');
  if (info.Config?.Labels?.['minepanel.managed'] !== 'true') {
    throw new Error('Managed container label is missing');
  }
  if (info.Config?.Labels?.['minepanel.server-id'] !== serverId) {
    throw new Error('Managed container server label is wrong');
  }
  if (info.HostConfig?.Memory !== 512 * 1024 * 1024) throw new Error('Memory limit is wrong');
  if (info.HostConfig?.NanoCpus !== 1_000_000_000) throw new Error('CPU quota is wrong');
  if (info.HostConfig?.PidsLimit !== 512) throw new Error('PIDs limit is wrong');
  if (info.HostConfig?.Privileged !== false) throw new Error('Privileged mode is enabled');
  if ((info.HostConfig?.CapAdd ?? []).length !== 0) throw new Error('Added capabilities are enabled');
  if (info.HostConfig?.NetworkMode !== networkName) throw new Error('Managed network is wrong');
  if (info.HostConfig?.PortBindings?.['25565/tcp']?.[0]?.HostPort !== String(minecraftPort)) {
    throw new Error('Minecraft port binding is wrong');
  }
  if (info.HostConfig?.PortBindings?.['25575/tcp']) {
    throw new Error('RCON port must not be mapped');
  }
  if (
    info.NetworkSettings?.Ports &&
    Object.prototype.hasOwnProperty.call(info.NetworkSettings.Ports, '25575/tcp')
  ) {
    throw new Error('RCON port must not be exposed');
  }

  const mount = info.Mounts?.find((candidate) => candidate.Destination === '/data');
  if (!mount || mount.Source !== expectedDataDir || mount.RW !== true) {
    throw new Error('Minecraft data bind mount is wrong');
  }
  if (!info.NetworkSettings?.Networks?.[networkName]) throw new Error('Network attachment is missing');
  return info;
};

const pullImage = async () => {
  const stream = await docker.pull(image);
  await new Promise((resolve, reject) => {
    docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
  });
};

const consoleUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const parseConsoleResponse = (body, label, requireMinecraftList) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`${label} response is not a JSON object`);
  }
  if (typeof body.commandId !== 'string' || !consoleUuidPattern.test(body.commandId)) {
    throw new Error(`${label} commandId is not a UUID`);
  }
  if (typeof body.output !== 'string') {
    throw new Error(`${label} output is not a string`);
  }
  if (body.truncated !== false) {
    throw new Error(`${label} truncated flag is not false`);
  }
  if (body.output.includes(String.fromCharCode(0x1b)) || /\[[0-9;]*m/u.test(body.output)) {
    throw new Error(`${label} output contains ANSI/ESC residue`);
  }
  if (requireMinecraftList) {
    if (!body.output.trim()) {
      throw new Error(`${label} output is empty`);
    }
    if (/Usage:|rcon-cli|--host|--port|--config/iu.test(body.output)) {
      throw new Error(`${label} output looks like rcon-cli help instead of a Minecraft list response`);
    }
    if (!/players? online/iu.test(body.output)) {
      throw new Error(`${label} output is not a recognisable Minecraft list response`);
    }
  }
  return { commandId: body.commandId, output: body.output };
};

const execInManagedContainer = async (container, command) => {
  const exec = await container.exec({
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Privileged: false,
    User: '1000:1000',
    Cmd: command,
  });
  let stream;
  try {
    stream = await exec.start({ Detach: false, Tty: false });
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      stream.on('data', () => {
        // drain only; probe output is intentionally ignored
      });
      stream.on('error', (error) => finish(error));
      stream.on('end', () => finish());
      stream.on('close', () => finish());
    });
  } finally {
    try {
      stream?.destroy();
    } catch {}
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const inspected = await exec.inspect();
    if (inspected.Running === false) return inspected;
    await sleep(100);
  }
  throw new Error('Console prerequisite exec did not terminate');
};

const assertWatchdogFixture = async () => {
  let fixture;
  try {
    fixture = await docker.createContainer({
      name: `minepanel-console-watchdog-${process.pid}`,
      Image: image,
      Entrypoint: ['/bin/sh', '-c', 'timeout -k 1s 7s sleep 30'],
      Cmd: [],
      User: '1000:1000',
      HostConfig: { NetworkMode: 'none', AutoRemove: false },
    });
    const startedAt = Date.now();
    await fixture.start();
    const result = await fixture.wait();
    const elapsedMs = Date.now() - startedAt;
    const exitCode = result?.StatusCode;
    if (exitCode !== 124 && exitCode !== 137) {
      throw new Error(`Watchdog fixture returned unexpected exit code ${exitCode}`);
    }
    if (elapsedMs < 6000 || elapsedMs > 15000) {
      throw new Error(`Watchdog fixture elapsed out of bounds: ${elapsedMs}ms`);
    }
    console.log(`trusted console watchdog fixture passed (exit ${exitCode}, ${elapsedMs}ms)`);
  } finally {
    if (fixture) {
      try {
        await fixture.remove({ force: true });
      } catch {}
    }
  }
};

const queryConsolePersistence = async (requestId) => {
  if (!sql) throw new Error('Database client is not initialised');
  const audits = await sql`
    SELECT action, outcome, actor_type, actor_id, target_type, target_id,
           request_id, metadata, seq
    FROM audit_log
    WHERE request_id = ${requestId}
    ORDER BY seq
  `;
  const events = await sql`
    SELECT type, actor_type, actor_id, target_type, target_id, request_id, payload, seq
    FROM system_events
    WHERE request_id = ${requestId}
    ORDER BY seq
  `;
  return { audits, events };
};

const assertConsolePersistence = async ({
  requestId,
  commandId,
  verb,
  serverId: targetServerId,
  adminId: actorId,
  truncated,
}) => {
  const { audits, events } = await queryConsolePersistence(requestId);
  if (audits.length !== 2) {
    throw new Error(`Expected 2 console audit rows for ${verb}, got ${audits.length}`);
  }
  const [dispatch, execute] = audits;
  const sameIdentity = (row) =>
    row.actor_type === 'USER' &&
    row.actor_id === actorId &&
    row.target_type === 'server' &&
    row.target_id === targetServerId &&
    row.request_id === requestId;
  if (!sameIdentity(dispatch) || !sameIdentity(execute)) {
    throw new Error(`Console audit actor/target/requestId mismatch for ${verb}`);
  }
  if (dispatch.action !== 'server.console.dispatch' || dispatch.outcome !== 'SUCCESS') {
    throw new Error(`Console dispatch audit row is invalid for ${verb}`);
  }
  const dispatchMeta = dispatch.metadata;
  if (
    !dispatchMeta ||
    Array.isArray(dispatchMeta) ||
    Object.keys(dispatchMeta).sort().join(',') !== 'commandId,transport,verb' ||
    dispatchMeta.commandId !== commandId ||
    dispatchMeta.verb !== verb ||
    dispatchMeta.transport !== 'docker_exec'
  ) {
    throw new Error(`Console dispatch audit metadata is invalid for ${verb}`);
  }
  if (execute.action !== 'server.console.execute' || execute.outcome !== 'SUCCESS') {
    throw new Error(`Console execute audit row is invalid for ${verb}`);
  }
  const executeMeta = execute.metadata;
  if (
    !executeMeta ||
    Array.isArray(executeMeta) ||
    Object.keys(executeMeta).sort().join(',') !==
      'commandId,durationMs,transport,truncated,verb' ||
    executeMeta.commandId !== commandId ||
    executeMeta.verb !== verb ||
    executeMeta.transport !== 'docker_exec' ||
    !Number.isInteger(executeMeta.durationMs) ||
    executeMeta.durationMs < 0 ||
    executeMeta.truncated !== truncated
  ) {
    throw new Error(`Console execute audit metadata is invalid for ${verb}`);
  }
  if (!(Number(dispatch.seq) < Number(execute.seq))) {
    throw new Error(`Console dispatch audit must commit before execute for ${verb}`);
  }
  if (events.length !== 1) {
    throw new Error(`Expected 1 console completed event for ${verb}, got ${events.length}`);
  }
  const event = events[0];
  const payload = event.payload;
  if (
    event.type !== 'server.console.completed' ||
    !sameIdentity(event) ||
    !payload ||
    Array.isArray(payload) ||
    Object.keys(payload).sort().join(',') !== 'commandId,from,to,transport,truncated,verb' ||
    payload.commandId !== commandId ||
    payload.verb !== verb ||
    payload.transport !== 'docker_exec' ||
    payload.from !== 'DISPATCH_AUTHORIZED' ||
    payload.to !== 'COMPLETED' ||
    payload.truncated !== truncated
  ) {
    throw new Error(`Console completed event is invalid for ${verb}`);
  }
  return { audits, events };
};

const assertNoSentinelLeak = (entries, persisted, logs) => {
  for (const [label, text] of entries) {
    if (!text || text.length < 8) continue;
    const escaped = JSON.stringify(text).slice(1, -1);
    if (persisted.includes(text) || persisted.includes(escaped)) {
      throw new Error(`Console sentinel leak in audit/events: ${label}`);
    }
    if (logs.includes(text)) {
      throw new Error(`Console sentinel leak in backend logs: ${label}`);
    }
  }
};

try {
  await pullImage();

  network = await docker.createNetwork({
    Name: networkName,
    Driver: 'bridge',
    Labels: { 'minepanel.test': 'trusted-lifecycle' },
  });

  const environment = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'trusted-lifecycle-jwt-secret-long-enough',
    JWT_EXPIRES_IN: '15m',
    JWT_REFRESH_EXPIRES_IN: '7d',
    ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000000',
    SETUP_TOKEN: 'trusted-lifecycle-setup-token',
    DOCKER_SOCKET: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
    DOCKER_NETWORK: networkName,
    MC_DATA_PATH: dataRoot,
    MC_DATA_BIND_SOURCE: dataRoot,
    MINECRAFT_IMAGE: image,
    MIN_FREE_DISK_MB: '1',
    MC_CPU_NANO_CPUS: '1000000000',
    MC_PIDS_LIMIT: '512',
    MC_PORT_MIN: String(minecraftPort),
    MC_PORT_MAX: String(minecraftPort),
    MAX_MEMORY_RATIO: '0.9',
    STOP_WARN_SECONDS: '0',
    REQUIRE_ADMIN_APPROVAL: 'false',
    PORT: String(port),
    SERVER_CONSOLE_ENABLED: 'true',
  };

  backendLogs = '';
  child = spawn('bun', ['dist/src/main.js'], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => {
    backendLogs += chunk.toString('utf8');
    process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    backendLogs += chunk.toString('utf8');
    process.stderr.write(chunk);
  });

  await waitFor(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        return response.status === 200 || response.status === 503;
      } catch {
        return false;
      }
    },
    120_000,
    'MinePanel HTTP readiness',
  );

  const info = await fetchJson('GET', '/api/info');
  if (info.body?.capabilities?.servers?.consoleCommands !== true) {
    throw new Error('Trusted harness expected capabilities.servers.consoleCommands=true');
  }

  await fetchJson('POST', '/api/setup/init', {
    email: 'trusted-lifecycle@example.com',
    username: 'trustedlifecycle',
    password: 'TrustedPass123!',
  }, undefined, 'trusted-lifecycle-setup-token').then(({ response }) => {
    if (response.status !== 201) throw new Error('Bootstrap did not create the admin');
  });

  const login = await fetchJson('POST', '/api/auth/login', {
    identifier: 'trustedlifecycle',
    password: 'TrustedPass123!',
  });
  const cookie = cookieHeader(login.response);
  if (!cookie) throw new Error('Login did not issue session cookies');
  const adminId = login.body?.id;
  if (!adminId) throw new Error('Admin login response did not include the user id');
  sql = postgres(databaseUrl, { max: 1 });

  const created = await fetchJson('POST', '/api/servers', {
    name: 'Trusted Lifecycle',
    provider: 'PAPER',
    version: '1.21.1',
    memoryLimitMb: 512,
    port: minecraftPort,
  }, cookie);
  serverId = created.body.id;
  const managed = await docker.listContainers({
    all: true,
    filters: { label: [`minepanel.server-id=${serverId}`] },
  });
  containerId = managed[0]?.Id;
  if (!serverId || !containerId || created.body.status !== 'RUNNING') {
    throw new Error('Server creation did not produce a running managed container');
  }

  const container = docker.getContainer(containerId);
  const expectedDataDir = path.join(dataRoot, serverId);
  await assertDockerConfig(container, expectedDataDir);
  await waitForMinecraftReady(container, undefined, 'Minecraft container readiness');

  const networkInfo = await network.inspect();
  const attachedContainers = Object.keys(networkInfo.Containers ?? {});
  if (attachedContainers.length !== 1 || attachedContainers[0] !== containerId) {
    throw new Error('Minecraft network must contain only the managed server container');
  }

  const prerequisiteProbe = await execInManagedContainer(container, [
    '/bin/sh',
    '-c',
    'command -v rcon-cli >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 && test -r /data/.rcon-cli.yaml',
  ]);
  if (prerequisiteProbe.Running !== false || prerequisiteProbe.ExitCode !== 0) {
    throw new Error(
      'Console prerequisites failed as 1000:1000: rcon-cli/timeout missing or /data/.rcon-cli.yaml unreadable',
    );
  }
  console.log('trusted console prerequisites probe passed as 1000:1000');

  await assertWatchdogFixture();

  const consoleRoute = `/api/servers/${serverId}/console/commands`;
  const unauth = await requestJson('POST', consoleRoute, { command: 'list' });
  if (unauth.status !== 401) {
    throw new Error(`Unauthenticated console request expected 401, got ${unauth.status}`);
  }
  assertNoStore(unauth.response, 'unauthenticated console');

  const nonAdminUsername = `consoleuser${String(Date.now()).slice(-8)}`;
  const registered = await fetchJson('POST', '/api/auth/register', {
    email: `${nonAdminUsername}@example.com`,
    username: nonAdminUsername,
    password: 'TrustedUser123!',
  });
  if (registered.response.status !== 201) {
    throw new Error('Console negative-role fixture registration did not return 201');
  }
  const nonAdminLogin = await fetchJson('POST', '/api/auth/login', {
    identifier: nonAdminUsername,
    password: 'TrustedUser123!',
  });
  const nonAdminCookie = cookieHeader(nonAdminLogin.response);
  if (!nonAdminCookie) throw new Error('Non-admin fixture login did not issue session cookies');
  const forbidden = await requestJson(
    'POST',
    consoleRoute,
    { command: 'list' },
    nonAdminCookie,
  );
  if (forbidden.status !== 403) {
    throw new Error(`Non-ADMIN console request expected 403, got ${forbidden.status}`);
  }
  assertNoStore(forbidden.response, 'non-admin console');

  const stamp = Date.now();
  const listRequestId = `trusted-console-list-${stamp}`;
  const listResponse = await fetchJson(
    'POST',
    consoleRoute,
    { command: 'list' },
    cookie,
    undefined,
    listRequestId,
  );
  assertNoStore(listResponse.response, 'console list');
  const listResult = parseConsoleResponse(listResponse.body, 'list', true);

  const sayText = `TrustedConsoleSmoke ${stamp} ✅ café 中文`;
  const sayRequestId = `trusted-console-say-${stamp}`;
  const sayResponse = await fetchJson(
    'POST',
    consoleRoute,
    { command: `say ${sayText}` },
    cookie,
    undefined,
    sayRequestId,
  );
  assertNoStore(sayResponse.response, 'console say');
  const sayResult = parseConsoleResponse(sayResponse.body, 'say', false);
  if (sayResult.commandId === listResult.commandId) {
    throw new Error('Console commandId must be unique per request');
  }

  const listPersistence = await assertConsolePersistence({
    requestId: listRequestId,
    commandId: listResult.commandId,
    verb: 'list',
    serverId,
    adminId,
    truncated: false,
  });
  const sayPersistence = await assertConsolePersistence({
    requestId: sayRequestId,
    commandId: sayResult.commandId,
    verb: 'say',
    serverId,
    adminId,
    truncated: false,
  });
  await sleep(250);
  const persistedBlob = JSON.stringify({ list: listPersistence, say: sayPersistence });
  assertNoSentinelLeak(
    [
      ['say command text', sayText],
      ['list rcon response', listResult.output.trim()],
      ['say rcon response', sayResult.output.trim()],
    ],
    persistedBlob,
    backendLogs,
  );
  console.log('trusted console broker list/say audit, event and sentinel checks passed');

  const restartBoundary = Math.floor(Date.now() / 1000);
  const restart = await fetchJson('POST', `/api/servers/${serverId}/restart`, undefined, cookie);
  if (restart.body?.status !== 'RUNNING') {
    throw new Error('Restart did not return a RUNNING server');
  }
  await waitFor(
    async () => (await container.inspect()).State?.Running === true,
    60_000,
    'container running after restart',
  );
  await waitForMinecraftReady(
    container,
    restartBoundary,
    'Minecraft readiness after restart',
  );
  console.log('trusted console post-command restart passed');

  await fetchJson('POST', `/api/servers/${serverId}/stop`, undefined, cookie);
  await waitFor(
    async () => (await container.inspect()).State?.Running === false,
    60_000,
    'graceful Minecraft stop',
  );

  await fetchJson('DELETE', `/api/servers/${serverId}`, undefined, cookie);
  await waitFor(
    async () => {
      try {
        await container.inspect();
        return false;
      } catch (error) {
        return error?.statusCode === 404 || error?.status === 404;
      }
    },
    30_000,
    'container removal',
  );
  await access(expectedDataDir);
  console.log(`trusted Docker lifecycle passed for ${serverId}`);
} finally {
  if (sql) {
    try {
      await sql.end({ timeout: 5 });
    } catch {}
  }
  if (child && !child.killed) child.kill('SIGTERM');
  if (containerId) {
    try {
      const container = docker.getContainer(containerId);
      const info = await container.inspect();
      if (
        info.Config?.Labels?.['minepanel.managed'] === 'true' &&
        info.Config?.Labels?.['minepanel.server-id'] === serverId
      ) {
        await container.remove({ force: true });
      }
    } catch {}
  }
  if (network) {
    try {
      await network.remove();
    } catch {}
  }
  try {
    await rm(dataRoot, { recursive: true, force: true });
  } catch (error) {
    if (error?.code === 'EACCES') {
      const cleaner = await docker.createContainer({
        Image: image,
        Entrypoint: ['/bin/sh'],
        Cmd: ['-c', 'rm -rf /data'],
        HostConfig: {
          AutoRemove: true,
          Binds: [`${dataRoot}:/data`],
          NetworkMode: 'none',
        },
      });
      try {
        await cleaner.start();
        await cleaner.wait();
      } catch {}
      try {
        await cleaner.remove({ force: true });
      } catch {}
      try {
        await rm(dataRoot, { recursive: true, force: true });
      } catch {}
    }
  }
}
