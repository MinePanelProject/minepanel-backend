import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';
import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';
import { mintExecutionReceipt } from 'src/servers/execution-receipt-registry';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import {
  DockerPlayerTelemetrySource,
  decodePlayerLogLines,
  type PlayerTelemetryDockerSeam,
} from './docker-player-telemetry-source';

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

const openAdmission = (): RconAdmissionService =>
  new RconAdmissionService(undefined, {
    now: () => RCON_BOOT_BARRIER_MS,
    bootStartedAt: 0,
  });

describe('DockerPlayerTelemetrySource profile fence', () => {
  const sourceFor = (image: string, status = 'running') => {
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
        ticket: ExecutionTicket,
      ) => ({
        ok: false as const,
        reason: 'unavailable' as const,
        receipt: receiptFor(ticket, {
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
    return new DockerPlayerTelemetrySource(docker, openAdmission());
  };

  it('accepts only the approved pinned image and rejects paused targets', async () => {
    await expect(
      sourceFor(APPROVED_MINECRAFT_IMAGE).inspectRun('s', 'c', new AbortController().signal),
    ).resolves.toEqual({ ok: true, runIdentity: '2026-12-20T00:00:00Z' });
    await expect(
      sourceFor('other-image').inspectRun('s', 'c', new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'unsupported' });
    await expect(
      sourceFor(APPROVED_MINECRAFT_IMAGE, 'paused').inspectRun(
        's',
        'c',
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: false, reason: 'target_changed' });
  });
});

describe('DockerPlayerTelemetrySource telemetry admission', () => {
  it('returns admission_busy without calling Docker when the target lane is occupied and releases after sampling', async () => {
    const admission = openAdmission();
    const consoleLease = admission.reserveSlot('server-1', 'console');
    admission.handoff(consoleLease);
    admission.finish(
      consoleLease,
      receiptFor(consoleLease, {
        phase: 'OUTCOME_UNKNOWN',
        exitCode: null,
      }),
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
        ticket: ExecutionTicket,
      ) => {
        dockerCalls += 1;
        return {
          ok: true as const,
          count: 2,
          observedAt: new Date(),
          receipt: receiptFor(ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission);
    await expect(source.sampleList('server-1', 'c', new AbortController().signal)).resolves.toEqual(
      {
        ok: false,
        reason: 'admission_busy',
      },
    );
    expect(dockerCalls).toBe(0);
    await expect(source.sampleList('server-1', 'c', new AbortController().signal)).resolves.toEqual(
      {
        ok: false,
        reason: 'admission_busy',
      },
    );
    expect(dockerCalls).toBe(0);
    await expect(
      source.sampleList('server-2', 'c2', new AbortController().signal),
    ).resolves.toMatchObject({
      ok: true,
      count: 2,
    });
    expect(dockerCalls).toBe(1);
    admission.onModuleDestroy();
  });

  it('skips boot-held pre-existing targets without Docker, exempts new provisioning and opens at the shared boundary', async () => {
    let now = 1_000;
    const admission = new RconAdmissionService(undefined, {
      now: () => now,
      bootStartedAt: 1_000,
    });
    let dockerCalls = 0;
    const docker = {
      inspectContainer: async () => {
        throw new Error('unused');
      },
      samplePlayerList: async (
        _serverId: string,
        _containerId: string,
        _signal: AbortSignal,
        ticket: ExecutionTicket,
      ) => {
        dockerCalls += 1;
        return {
          ok: true as const,
          count: 1,
          observedAt: new Date(),
          receipt: receiptFor(ticket),
        };
      },
      openManagedLogStream: async () => ({
        ok: false as const,
        reason: 'source_unavailable' as const,
      }),
    } satisfies PlayerTelemetryDockerSeam;
    const source = new DockerPlayerTelemetrySource(docker, admission);

    await expect(
      source.sampleList('old-server', 'c-old', new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    expect(dockerCalls).toBe(0);

    admission.markProvisionedAfterBoot('new-server');
    await expect(
      source.sampleList('new-server', 'c-new', new AbortController().signal),
    ).resolves.toMatchObject({ ok: true, count: 1 });
    expect(dockerCalls).toBe(1);

    await expect(
      source.sampleList('old-server', 'c-old', new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });

    now = 1_000 + RCON_BOOT_BARRIER_MS;
    await expect(
      source.sampleList('old-server', 'c-old', new AbortController().signal),
    ).resolves.toMatchObject({ ok: true, count: 1 });
    expect(dockerCalls).toBe(2);
    admission.onModuleDestroy();
  });

  it('aborts an in-flight sample on shared admission shutdown and keeps an unproven outcome held', async () => {
    const admission = openAdmission();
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
        ticket: ExecutionTicket,
      ) => {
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
          receipt: receiptFor(ticket, {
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
    const source = new DockerPlayerTelemetrySource(docker, admission);
    const sample = source.sampleList('server-1', 'c', new AbortController().signal);
    await enteredPromise;
    expect(signalSeen?.aborted).toBe(false);
    admission.beginShutdown();
    expect(signalSeen?.aborted).toBe(true);
    expect(signalSeen?.reason).toBe('shutdown');
    await expect(sample).resolves.toEqual({ ok: false, reason: 'timeout' });
    await expect(admission.drainUntil(RCON_BOOT_BARRIER_MS)).resolves.toBe(false);
    await expect(
      source.sampleList('server-2', 'c2', new AbortController().signal),
    ).resolves.toEqual({ ok: false, reason: 'admission_busy' });
    admission.onModuleDestroy();
  });
});
