/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import type { DrizzleDB } from 'src/db/db.module';
import type { Server } from 'src/db/schema';
import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';
import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';
import { mintExecutionReceipt } from 'src/servers/execution-receipt-registry';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import { buildServerTargetTuple, type ServerTargetTuple } from 'src/servers/target-identity';
import {
  DockerPlayerTelemetrySource,
  decodePlayerLogLines,
  type PlayerTelemetryDockerSeam,
  type TelemetrySampleContext,
} from './docker-player-telemetry-source';
import type { CollectorLease, PlayerCollectorLeaseService } from './player-collector-lease.service';

const receiptFor = (
  ticket: ExecutionTicket,
  overrides: Partial<Parameters<typeof mintExecutionReceipt>[0]> = {},
): ExecutionReceipt =>
  mintExecutionReceipt({
    ticket,
    runIdentity: 'run-1',
    execId: 'exec-1',
    inspectionSequence: 1,
    phase: 'EXIT_CONFIRMED',
    startInvoked: true,
    exitCode: 0,
    ...overrides,
  });

const frame = (payload: Buffer): Buffer => {
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const streamOf = async function* (chunks: Buffer[]): AsyncGenerator<Buffer> {
  for (const chunk of chunks) yield chunk;
};

describe('decodePlayerLogLines', () => {
  it('accepts more than 64 KiB of short complete lines in one frame', async () => {
    const lines = Array.from({ length: 4_000 }, (_, index) => `[12:00:00] line ${index}`);
    const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
    expect(payload.length).toBeGreaterThan(64 * 1024);
    const decoded: string[] = [];
    for await (const line of decodePlayerLogLines(streamOf([frame(payload)]))) decoded.push(line);
    expect(decoded).toEqual(lines);
  });

  it('rejects an unterminated line above 1 KiB', async () => {
    const long = Buffer.from('x'.repeat(1_025), 'utf8');
    await expect(async () => {
      for await (const _line of decodePlayerLogLines(streamOf([frame(long)]))) {
        // no lines are yielded
      }
    }).rejects.toThrow('player log line overflow');
  });
});

const containerId = (seed: string): string =>
  crypto.createHash('sha256').update(seed).digest('hex');

const serverRow = (id: string, container: string): Server & { containerId: string } => ({
  id,
  name: `telemetry-${id.slice(0, 8)}`,
  provider: 'VANILLA',
  version: '1.21.1',
  port: 25565,
  containerId: container,
  status: 'RUNNING',
  maxPlayers: 20,
  difficulty: 'NORMAL',
  gamemode: 'SURVIVAL',
  pvp: true,
  memoryLimitMb: 1024,
  motd: null,
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: '/data/world',
  rconPassword: null,
  ownerId: crypto.randomUUID(),
  accessType: 'OPEN',
  createdAt: new Date(),
  updatedAt: new Date(),
});

const tupleOf = (row: Server): ServerTargetTuple => {
  const tuple = buildServerTargetTuple(row);
  if (tuple === null) throw new Error('invalid fixture tuple');
  return tuple;
};

const makeLease = (): CollectorLease => ({
  ownerId: crypto.randomUUID(),
  bootId: crypto.randomUUID(),
  generation: 1,
  expiresAt: new Date(Date.now() + 60_000),
});

/**
 * Minimal Drizzle-shaped double for the admission's ordered transaction: the
 * admission, its locks/fences/policy callbacks and the lease check run for real,
 * only PostgreSQL itself is replaced.
 */
const admissionDb = (state: {
  locked: Server;
  leaseCurrent: boolean;
  lease: CollectorLease;
}): DrizzleDB => {
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    for: async () => [state.locked],
    limit: async () =>
      state.leaseCurrent
        ? [
            {
              ownerId: state.lease.ownerId,
              generation: state.lease.generation,
              expiresAt: state.lease.expiresAt,
            },
          ]
        : [],
  };
  const tx = {
    execute: async () => [],
    select: () => selectChain,
  };
  // SAFETY: only the transaction/execute/select surface used by the admission
  // service is implemented; the cast satisfies the DrizzleDB type for the test.
  return {
    transaction: async <T>(callback: (inner: typeof tx) => Promise<T>): Promise<T> => callback(tx),
  } as never;
};

const leasesFor = (state: {
  leaseCurrent: boolean;
}): Pick<PlayerCollectorLeaseService, 'isCurrent'> => ({
  isCurrent: async () => state.leaseCurrent,
});

const openAdmission = (state: {
  locked: Server;
  leaseCurrent: boolean;
  lease: CollectorLease;
}): RconAdmissionService =>
  new RconAdmissionService(
    undefined,
    { now: () => RCON_BOOT_BARRIER_MS, bootStartedAt: 0 },
    admissionDb(state),
  );

const contextFor = (
  row: Server,
  lease: CollectorLease,
  expectedRunIdentity = '2026-12-20T00:00:00Z',
): TelemetrySampleContext => ({
  expectedTarget: tupleOf(row),
  expectedRunIdentity,
  lease,
});

describe('DockerPlayerTelemetrySource profile fence', () => {
  const sourceFor = (image: string, status = 'running') => {
    const row = serverRow(crypto.randomUUID(), containerId('profile'));
    const lease = makeLease();
    const state = { locked: row, leaseCurrent: true, lease };
    const docker = {
      inspectContainer: async (id: string) => ({
        id,
        name: 'test',
        image,
        status,
        running: true,
        restartCount: 0,
        startedAt: '2026-12-20T00:00:00Z',
        finishedAt: '',
        exitCode: 0,
        oomKilled: false,
      }),
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: { ticket: ExecutionTicket },
      ) => ({
        ok: false as const,
        reason: 'unavailable' as const,
        receipt: receiptFor(options.ticket, {
          runIdentity: null,
          execId: null,
          phase: 'NEVER_INVOKED',
          startInvoked: false,
          exitCode: null,
        }),
      }),
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, openAdmission(state), leasesFor(state));
    return { source, row, lease };
  };

  it('accepts only the approved pinned image and rejects paused targets', async () => {
    const approved = sourceFor(APPROVED_MINECRAFT_IMAGE);
    await expect(
      approved.source.inspectRun(
        approved.row.id,
        approved.row.containerId,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: true, runIdentity: '2026-12-20T00:00:00Z' });
    const other = sourceFor('other-image');
    await expect(
      other.source.inspectRun(other.row.id, other.row.containerId, new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'unsupported' });
    const paused = sourceFor(APPROVED_MINECRAFT_IMAGE, 'paused');
    await expect(
      paused.source.inspectRun(paused.row.id, paused.row.containerId, new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'target_changed' });
  });
});

describe('DockerPlayerTelemetrySource telemetry admission', () => {
  const fixture = () => {
    const row = serverRow(crypto.randomUUID(), containerId('admission'));
    const lease = makeLease();
    const state = { locked: row, leaseCurrent: true, lease };
    const admission = openAdmission(state);
    return { row, lease, state, admission };
  };

  it('maps denial reasons to admission_busy/target_changed without calling Docker', async () => {
    const { row, lease, state, admission } = fixture();
    // Hold the same server on the console lane of the same admission: the
    // telemetry lane must deny busy.
    const held = await admission.reserve({
      lane: 'console',
      serverId: row.id,
      expectedTarget: tupleOf(row),
    });
    expect(held.granted).toBe(true);
    const blocker = await admission.reserve({
      lane: 'telemetry',
      serverId: row.id,
      expectedTarget: tupleOf(row),
    });
    expect(blocker).toEqual({ granted: false, reason: 'busy' });

    let dockerCalls = 0;
    const docker = {
      inspectContainer: async () => {
        throw new Error('unused');
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: { ticket: ExecutionTicket },
      ) => {
        dockerCalls += 1;
        return {
          ok: true as const,
          count: 2,
          observedAt: new Date(),
          receipt: receiptFor(options.ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission, leasesFor(state));

    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    expect(dockerCalls).toBe(0);

    // Locked row drifted from the captured tuple -> target_changed.
    state.locked = serverRow(row.id, containerId('drifted'));
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'target_changed' });
    expect(dockerCalls).toBe(0);

    state.locked = row;
    // Collector lease lost while the ordered transaction runs -> admission_busy.
    state.leaseCurrent = false;
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    expect(dockerCalls).toBe(0);

    state.leaseCurrent = true;
    if (held.granted) held.reservation.cancelUnused();
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toMatchObject({ ok: true, count: 2 });
    expect(dockerCalls).toBe(1);
    admission.onModuleDestroy();
  });

  it('confirms before start, hands off once and enforces the start-edge gate and run binding', async () => {
    const { row, lease, state, admission } = fixture();
    const seen: string[] = [];
    let capturedRunIdentity: string | undefined;
    const docker = {
      inspectContainer: async () => {
        throw new Error('unused');
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: {
          ticket: ExecutionTicket;
          beforeStart: () => Promise<void>;
          assertStartAllowed: () => void;
          expectedRunIdentity?: string;
        },
      ) => {
        await options.beforeStart();
        seen.push('confirmed');
        options.assertStartAllowed();
        seen.push('gate');
        capturedRunIdentity = options.expectedRunIdentity;
        return {
          ok: true as const,
          count: 3,
          observedAt: new Date(),
          receipt: receiptFor(options.ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission, leasesFor(state));

    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toMatchObject({ ok: true, count: 3 });
    expect(seen).toEqual(['confirmed', 'gate']);
    expect(capturedRunIdentity).toBe('2026-12-20T00:00:00Z');

    // Ownership/shutdown loss between reservation and start denies with zero start.
    state.locked = row;
    let started = false;
    const gated = {
      ...docker,
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: {
          ticket: ExecutionTicket;
          beforeStart: () => Promise<void>;
          assertStartAllowed: () => void;
        },
      ) => {
        await options.beforeStart();
        admission.beginShutdown();
        try {
          options.assertStartAllowed();
        } catch {
          return {
            ok: false as const,
            reason: 'unavailable' as const,
            receipt: receiptFor(options.ticket, {
              runIdentity: null,
              execId: null,
              phase: 'NEVER_INVOKED' as const,
              startInvoked: false,
              exitCode: null,
            }),
          };
        }
        started = true;
        return {
          ok: true as const,
          count: 1,
          observedAt: new Date(),
          receipt: receiptFor(options.ticket),
        };
      },
    } satisfies PlayerTelemetryDockerSeam;
    const deniedSource = new DockerPlayerTelemetrySource(gated, admission, leasesFor(state));
    await expect(
      deniedSource.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(started).toBe(false);
    admission.onModuleDestroy();
  });

  it('skips boot-held pre-existing targets and opens after the shared barrier', async () => {
    let now = 1_000;
    const row = serverRow(crypto.randomUUID(), containerId('boot'));
    const lease = makeLease();
    const state = { locked: row, leaseCurrent: true, lease };
    const admission = new RconAdmissionService(
      undefined,
      { now: () => now, bootStartedAt: 1_000 },
      admissionDb(state),
    );
    let dockerCalls = 0;
    const docker = {
      inspectContainer: async () => {
        throw new Error('unused');
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: {
          ticket: ExecutionTicket;
          beforeStart: () => Promise<void>;
          assertStartAllowed: () => void;
        },
      ) => {
        await options.beforeStart();
        options.assertStartAllowed();
        dockerCalls += 1;
        return {
          ok: true as const,
          count: 1,
          observedAt: new Date(),
          receipt: receiptFor(options.ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission, leasesFor(state));

    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    expect(dockerCalls).toBe(0);

    admission.markProvisionedAfterBoot(row.id);
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toMatchObject({ ok: true, count: 1 });
    expect(dockerCalls).toBe(1);

    now = 1_000 + RCON_BOOT_BARRIER_MS;
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toMatchObject({ ok: true, count: 1 });
    expect(dockerCalls).toBe(2);
    admission.onModuleDestroy();
  });

  it('aborts an in-flight sample on shared admission shutdown and keeps an unproven outcome held', async () => {
    const { row, lease, state, admission } = fixture();
    let entered: () => void = () => {};
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let signalSeen: AbortSignal | undefined;
    const docker = {
      inspectContainer: async () => {
        throw new Error('unused');
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        signal: AbortSignal,
        options: {
          ticket: ExecutionTicket;
          beforeStart: () => Promise<void>;
          assertStartAllowed: () => void;
        },
      ) => {
        await options.beforeStart();
        options.assertStartAllowed();
        signalSeen = signal;
        entered();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          ok: false as const,
          reason: 'timeout' as const,
          receipt: receiptFor(options.ticket, {
            phase: 'OUTCOME_UNKNOWN',
            exitCode: null,
          }),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission, leasesFor(state));
    const sample = source.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    await enteredPromise;
    expect(signalSeen?.aborted).toBe(false);
    admission.beginShutdown();
    expect(signalSeen?.aborted).toBe(true);
    expect(signalSeen?.reason).toBe('shutdown');
    await expect(sample).resolves.toEqual({ ok: false, reason: 'timeout' });
    await expect(admission.drainUntil(RCON_BOOT_BARRIER_MS)).resolves.toBe(false);
    await expect(
      source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease),
      ),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    admission.onModuleDestroy();
  });
});
