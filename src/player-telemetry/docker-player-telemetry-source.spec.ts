/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening */
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import type { DrizzleDB } from 'src/db/db.module';
import type { Server } from 'src/db/schema';
import { DockerService } from 'src/docker/docker.service';
import {
  evaluateRuntimeTarget,
  type RuntimeTargetExpectation,
} from 'src/docker/runtime-target-identity';
import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import { buildServerTargetTuple, type ServerTargetTuple } from 'src/servers/target-identity';
import {
  runtimeDriftCases,
  runtimeExcludedFieldCases,
  runtimeMalformedCases,
} from '../../test/support/runtime-drift-cases';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
  type RuntimeInspectRecord,
  runtimeBindSource,
} from '../../test/support/runtime-inspect-fixture';
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from '../../test/support/trusted-receipt-factory';
import {
  DockerPlayerTelemetrySource,
  decodePlayerLogLines,
  type PlayerTelemetryDockerSeam,
  type TelemetrySampleContext,
} from './docker-player-telemetry-source';
import type { CollectorLease, PlayerCollectorLeaseService } from './player-collector-lease.service';

const receiptFor = (
  ticket: ExecutionTicket,
  overrides: Partial<TrustedReceiptSpec> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, {
    phase: 'EXIT_CONFIRMED',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-1',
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
  expectedRunIdentity = '2026-12-20T00:00:00.000000000Z',
): TelemetrySampleContext => ({
  expectedTarget: tupleOf(row),
  expectedRunIdentity,
  lease,
});

describe('DockerPlayerTelemetrySource profile fence', () => {
  const expectationFor = (row: Server & { containerId: string }): RuntimeTargetExpectation => ({
    serverId: row.id,
    containerId: row.containerId,
    dataBindSource: runtimeBindSource(row.id),
    approvedImageId: RUNTIME_TEST_IMAGE_ID,
  });

  const sourceFor = (overrides: { imageId?: string; paused?: boolean; startedAt?: string }) => {
    const row = serverRow(crypto.randomUUID(), containerId('profile'));
    const lease = makeLease();
    const state = { locked: row, leaseCurrent: true, lease };
    const docker = {
      inspectRuntimeTarget: async () => {
        const evaluated = evaluateRuntimeTarget(
          makeRuntimeContainerInspect({
            serverId: row.id,
            containerId: row.containerId,
            imageId: overrides.imageId ?? RUNTIME_TEST_IMAGE_ID,
            paused: overrides.paused ?? false,
            startedAt: overrides.startedAt ?? RUNTIME_TEST_STARTED_AT_CANONICAL,
          }),
          expectationFor(row),
        );
        return evaluated.ok
          ? { ok: true as const, tuple: evaluated.tuple }
          : {
              ok: false as const,
              reason: evaluated.reason === 'image_unapproved' ? 'unsupported' : 'target_changed',
            };
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        options: { ticket: ExecutionTicket },
      ) => ({
        ok: false as const,
        reason: 'unavailable' as const,
        receipt: await receiptFor(options.ticket, {
          runIdentity: null,
          execId: null,
          phase: 'NEVER_INVOKED',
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

  it('accepts only the daemon image ID resolved from the approved reference and rejects paused targets', async () => {
    const approved = sourceFor({});
    await expect(
      approved.source.inspectRun(
        approved.row.id,
        approved.row.containerId,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: true, runIdentity: RUNTIME_TEST_STARTED_AT_CANONICAL });
    const other = sourceFor({ imageId: `sha256:${'f'.repeat(64)}` });
    await expect(
      other.source.inspectRun(other.row.id, other.row.containerId, new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'unsupported' });
    const paused = sourceFor({ paused: true });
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
      inspectRuntimeTarget: async () => {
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
          count: 2,
          observedAt: new Date(),
          receipt: await receiptFor(options.ticket),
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
    const completed = await source.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    expect(completed).toMatchObject({ ok: true, count: 2 });
    // The reservation stays held after sampleList returns and is only settled
    // through the completion handle after the collector's writer settles.
    expect(() => admission.assertTargetIdleInTx({} as never, row.id)).toThrow();
    completed.completion?.settle(true);
    expect(() => admission.assertTargetIdleInTx({} as never, row.id)).not.toThrow();
    expect(dockerCalls).toBe(1);
    admission.onModuleDestroy();
  });

  it('confirms before start, hands off once and enforces the start-edge gate and run binding', async () => {
    const { row, lease, state, admission } = fixture();
    const seen: string[] = [];
    let capturedRunIdentity: string | undefined;
    const docker = {
      inspectRuntimeTarget: async () => {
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
          receipt: await receiptFor(options.ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission, leasesFor(state));

    const firstSample = await source.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    expect(firstSample).toMatchObject({ ok: true, count: 3 });
    expect(firstSample.completion).toBeDefined();
    expect(firstSample.completion?.settle).toBeInstanceOf(Function);
    expect(seen).toEqual(['confirmed', 'gate']);
    expect(capturedRunIdentity).toBe('2026-12-20T00:00:00.000000000Z');
    firstSample.completion?.settle(true);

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
            receipt: await receiptFor(options.ticket, {
              runIdentity: null,
              execId: null,
              phase: 'NEVER_INVOKED' as const,
              exitCode: null,
            }),
          };
        }
        started = true;
        return {
          ok: true as const,
          count: 1,
          observedAt: new Date(),
          receipt: await receiptFor(options.ticket),
        };
      },
    } satisfies PlayerTelemetryDockerSeam;
    const deniedSource = new DockerPlayerTelemetrySource(gated, admission, leasesFor(state));
    const deniedSample = await deniedSource.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    expect(deniedSample).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(started).toBe(false);
    deniedSample.completion?.settle(true);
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
      inspectRuntimeTarget: async () => {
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
          receipt: await receiptFor(options.ticket),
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
    const opened = await source.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    expect(opened).toMatchObject({ ok: true, count: 1 });
    opened.completion?.settle(true);
    expect(dockerCalls).toBe(1);

    now = 1_000 + RCON_BOOT_BARRIER_MS;
    const afterBarrier = await source.sampleList(
      row.id,
      row.containerId,
      new AbortController().signal,
      contextFor(row, lease),
    );
    expect(afterBarrier).toMatchObject({ ok: true, count: 1 });
    afterBarrier.completion?.settle(true);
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
      inspectRuntimeTarget: async () => {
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
          receipt: await receiptFor(options.ticket, {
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
    const timedOut = await sample;
    expect(timedOut).toMatchObject({ ok: false, reason: 'timeout' });
    // Unknown transport outcome: settling keeps the slot held for drain proof.
    timedOut.completion?.settle(true);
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

describe('DockerPlayerTelemetrySource runtime target drift at the Docker boundary', () => {
  const telemetryReply = (): Readable =>
    Readable.from([frame(Buffer.from('There are 0 of a max of 20 players online:'))]);

  const dockerServiceFor = (inspections: ReadonlyArray<RuntimeInspectRecord>) => {
    const queue = [...inspections];
    const execStart = jest.fn().mockImplementation(async () => telemetryReply());
    const exec = jest.fn(async () => ({
      id: 'exec-1',
      start: execStart,
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    }));
    const inspect = jest.fn(async () => {
      if (queue.length > 1) return queue.shift();
      return queue[0];
    });
    const fakeDocker = {
      getContainer: jest.fn(() => ({ inspect, exec })),
      getImage: jest.fn(() => ({
        inspect: jest.fn().mockResolvedValue({ Id: RUNTIME_TEST_IMAGE_ID }),
      })),
    };
    const docker = new DockerService(
      // SAFETY: DockerService only calls getContainer().inspect/exec and
      // getImage().inspect on the telemetry sample transport path.
      fakeDocker as unknown as ConstructorParameters<typeof DockerService>[0],
      new ConfigService({}),
    );
    return { docker, inspect, exec, execStart };
  };

  const sampleWith = async (
    row: Server & { containerId: string },
    docker: DockerService,
  ): Promise<Awaited<ReturnType<DockerPlayerTelemetrySource['sampleList']>>> => {
    const lease = makeLease();
    const admission = openAdmission({ locked: row, leaseCurrent: true, lease });
    const source = new DockerPlayerTelemetrySource(
      docker,
      admission,
      leasesFor({ leaseCurrent: true }),
    );
    try {
      return await source.sampleList(
        row.id,
        row.containerId,
        new AbortController().signal,
        contextFor(row, lease, RUNTIME_TEST_STARTED_AT_CANONICAL),
      );
    } finally {
      admission.onModuleDestroy();
    }
  };

  const rowFor = (): Server & { containerId: string } =>
    serverRow(
      crypto.randomUUID(),
      crypto.createHash('sha256').update(crypto.randomUUID()).digest('hex'),
    );

  const driftContextFor = (row: Server & { containerId: string }) => ({
    serverId: row.id,
    containerId: row.containerId,
    otherContainerId: crypto.randomBytes(32).toString('hex'),
    bindSource: runtimeBindSource(row.id),
  });

  it('rejects every included runtime field drift before exec.start with zero dispatch', async () => {
    const row = rowFor();
    const base = makeRuntimeContainerInspect({ serverId: row.id, containerId: row.containerId });
    for (const [name, mutate] of runtimeDriftCases(driftContextFor(row))) {
      const drifted = structuredClone(base);
      mutate(drifted);
      const { docker, exec, execStart } = dockerServiceFor([base, drifted]);
      const result = await sampleWith(row, docker);
      if (result.ok) throw new Error(`telemetry accepted pre-start drift on ${name}`);
      expect(result).toMatchObject({ ok: false, reason: 'target_changed' });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(execStart).not.toHaveBeenCalled();
    }
  });

  it('withholds every included runtime field drift after reply before releasing a count', async () => {
    const row = rowFor();
    const base = makeRuntimeContainerInspect({ serverId: row.id, containerId: row.containerId });
    for (const [name, mutate] of runtimeDriftCases(driftContextFor(row))) {
      const drifted = structuredClone(base);
      mutate(drifted);
      const { docker, execStart } = dockerServiceFor([base, base, drifted]);
      const result = await sampleWith(row, docker);
      if (result.ok) throw new Error(`telemetry released count on post-reply drift on ${name}`);
      expect(result).toMatchObject({ ok: false, reason: 'target_changed' });
      expect(execStart).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain('count');
    }
  });

  it('rejects every malformed or ambiguous runtime inspect with zero exec', async () => {
    const row = rowFor();
    const base = makeRuntimeContainerInspect({ serverId: row.id, containerId: row.containerId });
    for (const [name, mutate] of runtimeMalformedCases(runtimeBindSource(row.id))) {
      const malformed = structuredClone(base);
      mutate(malformed);
      const { docker, exec } = dockerServiceFor([malformed]);
      const result = await sampleWith(row, docker);
      if (result.ok) throw new Error(`telemetry accepted malformed inspect on ${name}`);
      expect(result).toMatchObject({ ok: false, reason: 'target_changed' });
      expect(exec).not.toHaveBeenCalled();
    }
  });

  it('accepts excluded display/timestamp field changes without false conflict', async () => {
    const row = rowFor();
    const base = makeRuntimeContainerInspect({ serverId: row.id, containerId: row.containerId });
    for (const [name, mutate] of runtimeExcludedFieldCases()) {
      const displayChanged = structuredClone(base);
      mutate(displayChanged);
      const { docker, execStart } = dockerServiceFor([base, displayChanged, displayChanged]);
      const result = await sampleWith(row, docker);
      if (!result.ok) throw new Error(`telemetry false conflict on excluded field ${name}`);
      expect(result.count).toBe(0);
      expect(execStart).toHaveBeenCalledTimes(1);
    }
  });
});
