import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Dockerode from 'dockerode';
import postgres from 'postgres';
import { io } from 'socket.io-client';
import {
  formatActiveResources,
  startTeardownWatchdog,
  stopSmokeChild,
} from './stop-smoke-child.mjs';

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
const configuredTeardownTimeoutMs = Number(process.env.LIFECYCLE_TEARDOWN_TIMEOUT_MS ?? 90_000);
const teardownTimeoutMs =
  Number.isFinite(configuredTeardownTimeoutMs) && configuredTeardownTimeoutMs > 0
    ? Math.floor(configuredTeardownTimeoutMs)
    : 90_000;
const minecraftPort = 25575;
const networkName = `minepanel-lifecycle-${process.pid}`;
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgresql://minepanel:minepanel@127.0.0.1:5432/minepanel';
const corsOrigin = process.env.CORS_ORIGIN ?? 'http://127.0.0.1:3000';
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
let lifecyclePassed = false;
let backendLogs = '';
const streamSockets = new Set();
const fixtureUserIds = new Set();
let execEventStream = null;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const requestJson = async (method, route, body, cookie, setupToken, requestId, origin) => {
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (cookie !== undefined) headers.set('cookie', cookie);
  if (setupToken !== undefined) headers.set('x-setup-token', setupToken);
  if (requestId !== undefined) headers.set('x-request-id', requestId);
  if (origin !== undefined) headers.set('origin', origin);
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

const fetchJson = async (method, route, body, cookie, setupToken, requestId, origin) => {
  const result = await requestJson(method, route, body, cookie, setupToken, requestId, origin);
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

// bumped only by sayViaBroker; any added console command in this block must bump it too
let expectedBrokerExecCreates = 0;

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

const streamUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const streamTicketPattern = /^[A-Za-z0-9_-]{43}$/u;
const ansiPattern = /\[[0-9;]*m/u;

const waitUntil = async (check, timeoutMs, description, intervalMs = 100) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
};

const waitForDockerLogText = async (container, text, description) => {
  await waitUntil(
    async () => {
      const logs = await container.logs({ stdout: true, stderr: true, tail: 1000 });
      return logs.toString('utf8').includes(text);
    },
    20_000,
    description,
    400,
  );
};
const waitForRconReadiness = async (container) => {
  const deadline = Date.now() + 15_000;
  let sawMarker = false;
  while (Date.now() < deadline) {
    const logs = await container.logs({ stdout: true, stderr: true, tail: 1000 });
    const text = logs.toString('utf8');
    if (/RCON running/iu.test(text)) {
      sawMarker = true;
      break;
    }
    // Some itzg image versions do not print the RCON marker; Done is the
    // documented readiness fallback. The settle below still gives RCON a
    // short window before the first broker command.
    if (/Done \(/u.test(text)) break;
    await sleep(400);
  }
  await sleep(1_200);
  if (sawMarker) console.log('trusted Minecraft RCON log marker observed');
};

const parseTicketResponse = (result, label) => {
  if (result.status !== 200) {
    throw new Error(`${label} ticket expected 200, got ${result.status}`);
  }
  assertNoStore(result.response, `${label} ticket`);
  const body = result.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`${label} ticket response is not an object`);
  }
  if (Object.keys(body).sort().join(',') !== 'expiresAt,ticket') {
    throw new Error(`${label} ticket response keys are unexpected`);
  }
  if (typeof body.ticket !== 'string' || !streamTicketPattern.test(body.ticket)) {
    throw new Error(`${label} ticket is not a canonical 43-char base64url value`);
  }
  const expiresAt = Date.parse(body.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() - 1000 || expiresAt > Date.now() + 65_000) {
    throw new Error(`${label} ticket expiresAt is out of bounds`);
  }
  return { ticket: body.ticket, expiresAt: body.expiresAt };
};

const mintStreamTicket = async (sessionCookie, label) => {
  const requestId = `trusted-stream-ticket-${label}-${Date.now()}`;
  const result = await requestJson(
    'POST',
    '/api/realtime/ticket',
    { serverId },
    sessionCookie,
    undefined,
    requestId,
    corsOrigin,
  );
  const parsed = parseTicketResponse(result, label);
  return { ...parsed, requestId };
};

const validateStartedPayload = (payload, label) => {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`${label} started payload is not an object`);
  }
  if (Object.keys(payload).sort().join(',') !== 'expiresAt,serverId,streamId') {
    throw new Error(`${label} started payload keys are unexpected`);
  }
  if (typeof payload.streamId !== 'string' || !streamUuidPattern.test(payload.streamId)) {
    throw new Error(`${label} started streamId is not a UUID`);
  }
  if (payload.serverId !== serverId) {
    throw new Error(`${label} started serverId mismatch`);
  }
  const expiresAt = Date.parse(payload.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() - 1000) {
    throw new Error(`${label} started expiresAt is invalid`);
  }
  return payload;
};

const validateStreamChunk = (chunk, expectedStreamId, label) => {
  if (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk)) {
    throw new Error(`${label} chunk payload is not an object`);
  }
  if (Object.keys(chunk).sort().join(',') !== 'lines,omittedLines,seq,streamId') {
    throw new Error(`${label} chunk payload keys are unexpected`);
  }
  if (chunk.streamId !== expectedStreamId) throw new Error(`${label} chunk streamId mismatch`);
  if (!Number.isInteger(chunk.seq) || chunk.seq < 1) throw new Error(`${label} chunk seq is invalid`);
  if (!Number.isInteger(chunk.omittedLines) || chunk.omittedLines < 0) {
    throw new Error(`${label} chunk omittedLines is invalid`);
  }
  if (!Array.isArray(chunk.lines)) throw new Error(`${label} chunk lines is not an array`);
  for (const line of chunk.lines) {
    if (line === null || typeof line !== 'object' || Array.isArray(line)) {
      throw new Error(`${label} chunk line is not an object`);
    }
    if (Object.keys(line).sort().join(',') !== 'channel,text') {
      throw new Error(`${label} chunk line keys are unexpected`);
    }
    if (line.channel !== 'stdout' && line.channel !== 'stderr') {
      throw new Error(`${label} chunk line channel is invalid`);
    }
    if (typeof line.text !== 'string') throw new Error(`${label} chunk line text is not a string`);
    if (line.text.includes(String.fromCharCode(0x1b)) || ansiPattern.test(line.text)) {
      throw new Error(`${label} chunk line contains ANSI/ESC residue`);
    }
  }
  return chunk.lines;
};

const assertStreamChunks = (state, label) => {
  let previousSeq = 0;
  const lines = [];
  for (const chunk of state.chunks) {
    const chunkLines = validateStreamChunk(chunk, state.started.streamId, label);
    if (chunk.seq <= previousSeq) throw new Error(`${label} chunk seq is not strictly increasing`);
    previousSeq = chunk.seq;
    lines.push(...chunkLines);
  }
  if (state.chunkBeforeStarted) throw new Error(`${label} received a chunk before started`);
  return lines;
};

const openConsoleStream = async (ticket, label) => {
  const socket = io(`http://127.0.0.1:${port}/console-stream`, {
    path: '/socket.io',
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    auth: { ticket },
    extraHeaders: { Origin: corsOrigin },
  });
  streamSockets.add(socket);
  const state = {
    socket,
    label,
    started: null,
    stopped: null,
    chunks: [],
    ackCount: 0,
    chunkBeforeStarted: false,
    error: null,
  };
  socket.on('connect_error', (error) => {
    if (state.error === null) {
      state.error = error instanceof Error ? error : new Error(String(error));
    }
  });
  socket.on('disconnect', () => {
    if (state.started === null && state.error === null) {
      state.error = new Error(`${label} disconnected before started`);
    }
  });
  socket.on('server.console.stream.started', (payload) => {
    if (state.started === null) state.started = payload;
  });
  socket.on('server.console.stream.chunk', (payload, ack) => {
    if (state.started === null) state.chunkBeforeStarted = true;
    state.chunks.push(payload);
    if (typeof ack === 'function') {
      ack();
      state.ackCount += 1;
    }
  });
  socket.on('server.console.stream.stopped', (payload) => {
    if (state.stopped === null) state.stopped = payload;
  });
  await waitUntil(
    () => state.started !== null || state.error !== null,
    20_000,
    `${label} started`,
  );
  if (state.error !== null) throw state.error;
  validateStartedPayload(state.started, label);
  if (state.chunkBeforeStarted) throw new Error(`${label} chunk arrived before started`);
  return state;
};

const disconnectStream = async (state) => {
  const socket = state.socket;
  if (socket.connected) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      socket.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.close();
    });
  }
  try {
    socket.close();
    socket.io?.engine?.close?.();
  } catch {}
  streamSockets.delete(socket);
};

const sayViaBroker = async (consoleRoute, text, requestId, sessionCookie) => {
  const response = await fetchJson(
    'POST',
    consoleRoute,
    { command: `say ${text}` },
    sessionCookie,
    undefined,
    requestId,
  );
  assertNoStore(response.response, 'stream live say');
  expectedBrokerExecCreates += 1;
  return parseConsoleResponse(response.body, 'stream live say', false);
};

const assertStreamAuditPersistence = async ({
  requestId,
  actorId,
  targetServerId,
  streamId,
  expectedReason,
  expectedStopOutcome,
  label,
}) => {
  let persisted = null;
  await waitUntil(
    async () => {
      persisted = await queryConsolePersistence(requestId);
      return persisted.audits.length >= 2;
    },
    10_000,
    `${label} stream audit rows`,
    200,
  );
  if (persisted === null || persisted.audits.length !== 2) {
    throw new Error(
      `${label} expected 2 stream audit rows, got ${persisted?.audits?.length ?? 0}`,
    );
  }
  const [startedRow, stoppedRow] = persisted.audits;
  const sameIdentity = (row) =>
    row.actor_type === 'USER' &&
    row.actor_id === actorId &&
    row.target_type === 'server' &&
    row.target_id === targetServerId &&
    row.request_id === requestId;
  if (!sameIdentity(startedRow) || !sameIdentity(stoppedRow)) {
    throw new Error(`${label} stream audit actor/target/requestId mismatch`);
  }
  if (
    startedRow.action !== 'server.console.stream.started' ||
    startedRow.outcome !== 'SUCCESS'
  ) {
    throw new Error(`${label} started audit row is invalid`);
  }
  const startedMeta = startedRow.metadata;
  if (
    !startedMeta ||
    Array.isArray(startedMeta) ||
    Object.keys(startedMeta).sort().join(',') !== 'source,streamId' ||
    startedMeta.streamId !== streamId ||
    startedMeta.source !== 'docker_logs'
  ) {
    throw new Error(`${label} started audit metadata is invalid`);
  }
  if (
    stoppedRow.action !== 'server.console.stream.stopped' ||
    stoppedRow.outcome !== expectedStopOutcome
  ) {
    throw new Error(`${label} stopped audit row is invalid`);
  }
  const stoppedMeta = stoppedRow.metadata;
  if (
    !stoppedMeta ||
    Array.isArray(stoppedMeta) ||
    Object.keys(stoppedMeta).sort().join(',') !==
      'durationMs,omittedLines,reason,sentBytes,streamId' ||
    stoppedMeta.streamId !== streamId ||
    stoppedMeta.reason !== expectedReason ||
    !Number.isInteger(stoppedMeta.durationMs) ||
    stoppedMeta.durationMs < 0 ||
    !Number.isInteger(stoppedMeta.sentBytes) ||
    stoppedMeta.sentBytes < 0 ||
    !Number.isInteger(stoppedMeta.omittedLines) ||
    stoppedMeta.omittedLines < 0
  ) {
    throw new Error(`${label} stopped audit metadata is invalid`);
  }
  if (!(Number(startedRow.seq) < Number(stoppedRow.seq))) {
    throw new Error(`${label} stream start audit must precede stop audit`);
  }
  if (persisted.events.length !== 0) {
    throw new Error(`${label} must not emit system_events rows`);
  }
  return persisted;
};

const startExecEventWatcher = async (targetContainerId) => {
  const actions = [];
  // Docker can deliver an event created just before the watcher attaches
  // (the preceding console list is the usual one). Compare the event's own
  // creation time, not its delivery time, so a late replay cannot be counted
  // as a command issued inside this window.
  const watcherStartedAtNano = BigInt(Date.now()) * 1_000_000n;
  let buffer = '';
  execEventStream = await docker.getEvents({
    filters: { type: ['container'] },
  });
  execEventStream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        const action = String(event.Action ?? event.status ?? '');
        const containerRef = event.Actor?.Attributes?.container ?? event.Actor?.ID ?? null;
        const createdNano = event.timeNano === undefined ? null : BigInt(event.timeNano);
        if (
          action.startsWith('exec_create') &&
          containerRef === targetContainerId &&
          createdNano !== null &&
          createdNano >= watcherStartedAtNano
        ) {
          actions.push(action);
        }
      } catch {}
    }
  });
  execEventStream.on('error', () => {});
  return actions;
};

const stopExecEventWatcher = () => {
  if (execEventStream !== null) {
    try {
      execEventStream.destroy();
    } catch {}
    execEventStream = null;
  }
};

let lifecycleError;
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
    CORS_ORIGIN: corsOrigin,
    SERVER_CONSOLE_ENABLED: 'true',
    SERVER_CONSOLE_STREAM_ENABLED: 'true',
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
  if (info.body?.capabilities?.realtime?.consoleStream !== true) {
    throw new Error('Trusted harness expected capabilities.realtime.consoleStream=true');
  }
  if (info.body?.capabilities?.realtime?.websocketTicket !== false) {
    throw new Error('Trusted harness expected capabilities.realtime.websocketTicket=false');
  }
  if (info.body?.api?.protocolVersion !== 1) {
    throw new Error('Trusted harness expected protocolVersion=1');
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
  if (typeof nonAdminLogin.body?.id === 'string') fixtureUserIds.add(nonAdminLogin.body.id);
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

  await waitForRconReadiness(container);
  const stamp = Date.now();
  let listRequestId = `trusted-console-list-${stamp}-0`;
  let listResponse;
  // A 503 RconUnavailable means the broker did not dispatch an exec. A 504
  // ConsoleTimeout means it dispatched but RCON was still warming up; the
  // watcher below ignores exec_create events created before it starts, so a
  // bounded retry is safe and avoids a false CI failure. Never retry other
  // errors.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    listRequestId = `trusted-console-list-${stamp}-${attempt}`;
    const result = await requestJson(
      'POST',
      consoleRoute,
      { command: 'list' },
      cookie,
      undefined,
      listRequestId,
    );
    if (result.status >= 200 && result.status < 300) {
      listResponse = result;
      break;
    }
    const noDispatch = result.status === 503 && /RconUnavailable/u.test(result.text);
    const warmingUp = result.status === 504 && /ConsoleTimeout/u.test(result.text);
    if (!noDispatch && !warmingUp) {
      throw new Error(
        `POST ${consoleRoute} failed: ${result.status} ${result.text}`,
      );
    }
    if (attempt === 5) {
      throw new Error(
        warmingUp
          ? 'console list kept timing out after RCON readiness retries'
          : 'console list did not receive a dispatched response after 503 readiness retries',
      );
    }
    console.log(
      warmingUp
        ? 'console RCON still warming up (504 ConsoleTimeout); retrying list after a short wait'
        : 'console RCON not ready (503 RconUnavailable); retrying list after a short wait',
    );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  if (!listResponse) throw new Error('console list did not succeed after readiness retries');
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

  await waitForDockerLogText(container, sayText, 'pre-open console marker in Docker logs');
  const streamContainerBefore = await container.inspect();
  const execCreateActions = await startExecEventWatcher(containerId);
  await sleep(300);

  const modUsername = `streammod${String(stamp).slice(-8)}`;
  await fetchJson('POST', '/api/auth/register', {
    email: `${modUsername}@example.com`,
    username: modUsername,
    password: 'TrustedMod123!',
  });
  const modLoginInitial = await fetchJson('POST', '/api/auth/login', {
    identifier: modUsername,
    password: 'TrustedMod123!',
  });
  const modId = modLoginInitial.body?.id;
  if (!modId) throw new Error('MOD fixture login response did not include the user id');
  fixtureUserIds.add(modId);
  await fetchJson('PATCH', `/api/admin/users/${modId}/role`, { role: 'MOD' }, cookie);
  const modLogin = await fetchJson('POST', '/api/auth/login', {
    identifier: modUsername,
    password: 'TrustedMod123!',
  });
  const modCookie = cookieHeader(modLogin.response);
  if (!modCookie) throw new Error('MOD fixture login did not issue session cookies');
  const modGrant = await fetchJson(
    'POST',
    `/api/admin/users/${modId}/permissions`,
    { permission: 'SERVER_CONSOLE_READ', serverId },
    cookie,
  );
  const modGrantId = modGrant.body?.id;
  if (!modGrantId) throw new Error('MOD grant response did not include the grant id');

  const adminStreamTicket = await mintStreamTicket(cookie, 'admin');
  const adminStream = await openConsoleStream(adminStreamTicket.ticket, 'admin stream');
  const firstLiveText = `TrustedStreamLive ${stamp} ✅ café 中文`;
  const firstLiveRequestId = `trusted-stream-live-${stamp}`;
  await sayViaBroker(consoleRoute, firstLiveText, firstLiveRequestId, cookie);
  await waitForDockerLogText(container, firstLiveText, 'first live stream sentinel in Docker logs');
  await waitUntil(
    () =>
      adminStream.chunks.some((chunk) =>
        Array.isArray(chunk?.lines) &&
        chunk.lines.some((line) => typeof line?.text === 'string' && line.text.includes(firstLiveText)),
      ) || adminStream.error !== null,
    20_000,
    'first stream sentinel chunk',
  );
  if (adminStream.error !== null) throw adminStream.error;
  const firstAdminLines = assertStreamChunks(adminStream, 'admin stream');
  if (!firstAdminLines.some((line) => line.text.includes(firstLiveText))) {
    throw new Error('First stream chunk did not include the live sentinel');
  }
  if (firstAdminLines.map((line) => line.text).join('\n').includes(sayText)) {
    throw new Error('Pre-open marker appeared in streamed chunks (tail=0 backlog leak)');
  }
  if (adminStream.ackCount < 1) throw new Error('First stream chunk was not acknowledged');
  await sleep(150);
  await disconnectStream(adminStream);
  const adminAudit = await assertStreamAuditPersistence({
    requestId: adminStreamTicket.requestId,
    actorId: adminId,
    targetServerId: serverId,
    streamId: adminStream.started.streamId,
    expectedReason: 'client_disconnect',
    expectedStopOutcome: 'SUCCESS',
    label: 'admin stream',
  });
  assertNoSentinelLeak(
    [
      ['first stream sentinel', firstLiveText],
      ['pre-open marker', sayText],
      ['admin stream ticket', adminStreamTicket.ticket],
    ],
    JSON.stringify(adminAudit),
    backendLogs,
  );

  const beforeResumeInfo = await container.inspect();
  const resumeTicket = await mintStreamTicket(cookie, 'admin-resume');
  const resumeStream = await openConsoleStream(resumeTicket.ticket, 'admin resume stream');
  const secondLiveText = `TrustedStreamResume ${stamp} ✅ café 中文`;
  const secondLiveRequestId = `trusted-stream-resume-live-${stamp}`;
  await sayViaBroker(consoleRoute, secondLiveText, secondLiveRequestId, cookie);
  await waitForDockerLogText(container, secondLiveText, 'resume live stream sentinel in Docker logs');
  await waitUntil(
    () =>
      resumeStream.chunks.some((chunk) =>
        Array.isArray(chunk?.lines) &&
        chunk.lines.some((line) => typeof line?.text === 'string' && line.text.includes(secondLiveText)),
      ) || resumeStream.error !== null,
    20_000,
    'resume stream sentinel chunk',
  );
  if (resumeStream.error !== null) throw resumeStream.error;
  const resumeLines = assertStreamChunks(resumeStream, 'admin resume stream');
  const resumeJoined = resumeLines.map((line) => line.text).join('\n');
  if (!resumeJoined.includes(secondLiveText)) {
    throw new Error('Second reader chunk did not include the new live sentinel');
  }
  if (resumeJoined.includes(firstLiveText) || resumeJoined.includes(sayText)) {
    throw new Error('Second reader received backlog from an earlier stream/console marker');
  }
  if (resumeStream.ackCount < 1) throw new Error('Resume stream chunk was not acknowledged');
  await sleep(150);
  const afterResumeInfo = await container.inspect();
  if (
    afterResumeInfo.Id !== beforeResumeInfo.Id ||
    afterResumeInfo.State?.StartedAt !== beforeResumeInfo.State?.StartedAt ||
    afterResumeInfo.RestartCount !== beforeResumeInfo.RestartCount ||
    afterResumeInfo.State?.Running !== true
  ) {
    throw new Error('Releasing the stream slot must not restart or replace the Minecraft container');
  }
  await disconnectStream(resumeStream);
  const resumeAudit = await assertStreamAuditPersistence({
    requestId: resumeTicket.requestId,
    actorId: adminId,
    targetServerId: serverId,
    streamId: resumeStream.started.streamId,
    expectedReason: 'client_disconnect',
    expectedStopOutcome: 'SUCCESS',
    label: 'admin resume stream',
  });
  assertNoSentinelLeak(
    [
      ['resume stream sentinel', secondLiveText],
      ['first stream sentinel', firstLiveText],
      ['pre-open marker', sayText],
      ['resume stream ticket', resumeTicket.ticket],
    ],
    JSON.stringify(resumeAudit),
    backendLogs,
  );

  const modTicket = await mintStreamTicket(modCookie, 'mod-revoke');
  const modStream = await openConsoleStream(modTicket.ticket, 'mod revoke stream');
  await sleep(400);
  const modChunksBeforeRevoke = modStream.chunks.length;
  const revokeResult = await fetchJson(
    'DELETE',
    `/api/admin/users/${modId}/permissions/${modGrantId}`,
    undefined,
    cookie,
  );
  if (revokeResult.response.status !== 204) {
    throw new Error(`MOD grant revoke expected 204, got ${revokeResult.response.status}`);
  }
  const revokeStartedAt = Date.now();
  // test tolerance on a shared runner; the contract bound is 3 s + scheduling
  await waitUntil(
    () => modStream.stopped !== null || modStream.error !== null,
    8_000,
    'MOD revoked stream stopped',
  );
  if (Date.now() - revokeStartedAt > 8_000) {
    throw new Error('MOD revoked stream did not stop within the quiet-stream bound');
  }
  if (modStream.error !== null) throw modStream.error;
  if (
    modStream.stopped === null ||
    Object.keys(modStream.stopped).sort().join(',') !== 'code,streamId' ||
    modStream.stopped.streamId !== modStream.started.streamId ||
    modStream.stopped.code !== 'STREAM_REVOKED'
  ) {
    throw new Error('MOD revoked stream did not stop with STREAM_REVOKED');
  }
  await sleep(300);
  if (modStream.chunks.length !== modChunksBeforeRevoke) {
    throw new Error('Chunk delivered after stream grant revocation');
  }
  await disconnectStream(modStream);
  const modAudit = await assertStreamAuditPersistence({
    requestId: modTicket.requestId,
    actorId: modId,
    targetServerId: serverId,
    streamId: modStream.started.streamId,
    expectedReason: 'STREAM_REVOKED',
    expectedStopOutcome: 'FAILURE',
    label: 'mod revoked stream',
  });
  assertNoSentinelLeak(
    [['mod stream ticket', modTicket.ticket]],
    JSON.stringify(modAudit),
    backendLogs,
  );

  await waitUntil(
    () => execCreateActions.length >= expectedBrokerExecCreates,
    5_000,
    'broker say Docker exec_create events',
  );
  await sleep(300);
  stopExecEventWatcher();
  if (execCreateActions.length !== expectedBrokerExecCreates) {
    throw new Error(
      `Unexpected exec_create events during streaming: ${execCreateActions.length} vs ${expectedBrokerExecCreates} intentional broker say calls`,
    );
  }

  await assertDockerConfig(container, expectedDataDir);
  const streamInfoAfter = await container.inspect();
  if (
    streamInfoAfter.Id !== streamContainerBefore.Id ||
    streamInfoAfter.State?.StartedAt !== streamContainerBefore.State?.StartedAt ||
    streamInfoAfter.RestartCount !== streamContainerBefore.RestartCount ||
    streamInfoAfter.State?.Running !== true
  ) {
    throw new Error('Streaming steps changed the Minecraft container lifecycle state');
  }
  const streamNetworkInfo = await network.inspect();
  const streamAttached = Object.keys(streamNetworkInfo.Containers ?? {});
  if (streamAttached.length !== 1 || streamAttached[0] !== containerId) {
    throw new Error('Streaming steps changed Minecraft network attachments');
  }
  console.log('trusted console stream Slice 1 smoke checks passed');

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
  lifecyclePassed = true;
} catch (error) {
  lifecycleError = error;
} finally {
  const teardownStartedAt = Date.now();
  let teardownPhase = 'starting';
  let teardownError;
  const enterPhase = (phase) => {
    teardownPhase = phase;
    console.log(
      `trusted lifecycle teardown phase=${phase} t=${new Date().toISOString()} elapsedMs=${Date.now() - teardownStartedAt}`,
    );
  };
  const watchdog = startTeardownWatchdog({
    timeoutMs: teardownTimeoutMs,
    getPhase: () => teardownPhase,
    onStall: ({ phase, elapsedMs, activeResources }) => {
      console.error(
        `trusted lifecycle teardown stalled at phase=${phase} elapsedMs=${elapsedMs} active=[${activeResources}]`,
      );
      process.exit(1);
    },
  });
  try {
    enterPhase('socket.io clients');
    for (const socket of streamSockets) {
      try {
        socket.close();
        socket.io?.engine?.close?.();
        socket.io?.removeAllListeners?.();
        socket.removeAllListeners?.();
      } catch {}
    }
    streamSockets.clear();
    enterPhase('docker exec event watcher');
    stopExecEventWatcher();
    enterPhase('database');
    if (sql) {
      for (const userIdToDelete of fixtureUserIds) {
        try {
          await sql`DELETE FROM users WHERE id = ${userIdToDelete}`;
        } catch {}
      }
      try {
        await sql.end({ timeout: 5 });
      } catch {}
      sql = undefined;
    }
    enterPhase('backend child');
    try {
      // Default 25s SIGTERM grace (above the 20s RCON shutdown drain) then
      // SIGKILL escalation; bounded by the teardown watchdog. A clean shutdown
      // must exit 0 without requiring SIGKILL escalation.
      const backendStopStartedAt = Date.now();
      const stopResult = await stopSmokeChild(child);
      const backendStopElapsedMs = Date.now() - backendStopStartedAt;
      console.log(
        `trusted lifecycle backend stop ${JSON.stringify({
          escalated: stopResult.escalated,
          exitCode: stopResult.exitCode,
          signal: stopResult.signal,
          elapsedMs: backendStopElapsedMs,
        })}`,
      );
      if (stopResult.escalated || stopResult.exitCode !== 0) {
        throw new Error(
          `Smoke backend did not exit gracefully on SIGTERM: escalated=${stopResult.escalated} exitCode=${stopResult.exitCode} signal=${stopResult.signal}`,
        );
      }
    } catch (error) {
      teardownError = error instanceof Error ? error : new Error(String(error));
      console.error(`Smoke backend teardown failed: ${teardownError.message}`);
    }
    child = undefined;
    enterPhase('managed container');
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
    enterPhase('network');
    if (network) {
      try {
        await network.remove();
      } catch {}
    }
    enterPhase('data root');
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
    enterPhase('event loop drain');
    console.log(
      `trusted lifecycle teardown complete t=${new Date().toISOString()} elapsedMs=${Date.now() - teardownStartedAt} active=[${formatActiveResources()}]`,
    );
    if (teardownError !== undefined && lifecycleError === undefined) {
      throw teardownError;
    }
  } finally {
    watchdog.disarm();
  }
}
if (lifecycleError !== undefined) {
  throw lifecycleError;
}
if (lifecyclePassed) {
  console.log(`trusted Docker lifecycle passed for ${serverId} (cleanup complete)`);
  process.exit(0);
}
