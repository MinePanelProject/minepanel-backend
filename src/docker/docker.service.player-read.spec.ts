/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConsoleStartGateError } from 'src/console/console.errors';
import {
  PLAYER_READ_RAW_LIMIT_BYTES,
  PLAYER_READ_STDOUT_LIMIT_BYTES,
  type PlayerReadOperation,
  type PlayerReadTransportOptions,
  type PlayerReadTransportResult,
} from 'src/player-management/player-read.types';
import type { ExecutionTicket } from 'src/servers/execution-receipt';
import { verifyExecutionReceipt } from 'src/servers/execution-receipt';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT_CANONICAL,
} from '../../test/support/runtime-inspect-fixture';
import { DOCKERODE } from './docker.constants';
import { DockerService } from './docker.service';

const target = {
  serverId: '11111111-1111-4111-8111-111111111111',
  localContainerId: 'a'.repeat(64),
};

const WRAPPER = '\x1b[0m\n';

const frame = (type: number, payload: Buffer | string): Buffer => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

const makeStream = (chunks: Buffer[]): PassThrough => {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return stream;
};

const makeRuntimeInspect = (overrides?: { startedAt?: string; running?: boolean }) =>
  makeRuntimeContainerInspect({
    serverId: target.serverId,
    containerId: target.localContainerId,
    startedAt: overrides?.startedAt,
    running: overrides?.running,
  });

describe('DockerService player-read transport', () => {
  let service: DockerService;
  let containerInspections: jest.Mock;
  let imageInspections: jest.Mock;
  let execCreate: jest.Mock;
  let execStart: jest.Mock;
  let execTerminalInspect: jest.Mock;
  let controller: AbortController;

  const makeTicket = (): ExecutionTicket => ({
    serverId: target.serverId,
    lane: 'playerRead',
    generation: 1,
    ownerEpoch: null,
    deadline: 1_000_000,
    signal: controller.signal,
  });

  const options = (
    overrides?: Partial<PlayerReadTransportOptions>,
  ): PlayerReadTransportOptions => ({
    signal: controller.signal,
    beforeStart: jest.fn().mockResolvedValue(undefined),
    assertStartAllowed: jest.fn(),
    ticket: makeTicket(),
    expectedRunIdentity: RUNTIME_TEST_STARTED_AT_CANONICAL,
    ...overrides,
  });

  const run = (
    operation: PlayerReadOperation,
    transportOptions?: PlayerReadTransportOptions,
  ): Promise<PlayerReadTransportResult> =>
    service.executePlayerRead(target, operation, transportOptions ?? options());

  const setExec = (exec: { id?: string; start?: jest.Mock; inspect?: jest.Mock }): void => {
    execStart = exec.start ?? jest.fn();
    execTerminalInspect = exec.inspect ?? jest.fn();
    execCreate.mockResolvedValue({
      id: exec.id ?? 'exec-1',
      start: execStart,
      inspect: execTerminalInspect,
    });
  };

  beforeEach(async () => {
    controller = new AbortController();
    containerInspections = jest.fn().mockResolvedValue(makeRuntimeInspect());
    imageInspections = jest.fn().mockResolvedValue({ Id: RUNTIME_TEST_IMAGE_ID });
    execCreate = jest.fn();
    const container = {
      inspect: containerInspections,
      exec: execCreate,
    };
    const fakeDocker = {
      getContainer: jest.fn(() => container),
      getImage: jest.fn(() => ({ inspect: imageInspections })),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DockerService,
        { provide: DOCKERODE, useValue: fakeDocker },
        {
          provide: ConfigService,
          useValue: { get: (_key: string, defaultValue?: string | number) => defaultValue },
        },
      ],
    }).compile();
    service = module.get<DockerService>(DockerService);
  });

  it('executes the exact list argv and returns the strict A1 roster snapshot', async () => {
    const beforeStart = jest.fn().mockResolvedValue(undefined);
    const assertStartAllowed = jest.fn();
    setExec({
      start: jest
        .fn()
        .mockResolvedValue(
          makeStream([
            frame(1, `There are 2 of a max of 20 players online: Alice, Bob_1${WRAPPER}`),
          ]),
        ),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });

    const result = await run({ kind: 'roster.list' }, options({ beforeStart, assertStartAllowed }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toMatchObject({
      type: 'roster',
      count: 2,
      maxPlayers: 20,
      players: [{ name: 'Alice' }, { name: 'Bob_1' }],
    });
    expect(result.snapshot.observedAt).toBeInstanceOf(Date);
    const execOptions = execCreate.mock.calls[0]?.[0];
    expect(execOptions).toEqual({
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      User: '1000:1000',
      Cmd: [
        'timeout',
        '-k',
        '1s',
        '7s',
        'rcon-cli',
        '--host=127.0.0.1',
        '--port=25575',
        '--config=/data/.rcon-cli.yaml',
        '--',
        'list',
      ],
      abortSignal: expect.any(AbortSignal),
    });
    expect(beforeStart).toHaveBeenCalledTimes(1);
    expect(assertStartAllowed).toHaveBeenCalledTimes(1);
    expect(containerInspections).toHaveBeenCalledTimes(3);
    const view = verifyExecutionReceipt(result.receipt);
    expect(view?.phase).toBe('EXIT_CONFIRMED');
    expect(view?.exitCode).toBe(0);
    expect(view?.startInvoked).toBe(true);
    expect(JSON.stringify(result)).not.toContain('\\u001b[0m');
    expect(result).not.toHaveProperty('stdout');
  });

  it('serializes whitelist.list exactly and parses the empty whitelist reply', async () => {
    setExec({
      start: jest
        .fn()
        .mockResolvedValue(makeStream([frame(1, `There are no whitelisted players${WRAPPER}`)])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const result = await run({ kind: 'whitelist.list' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toMatchObject({ type: 'whitelist', players: [] });
    expect(execCreate.mock.calls[0]?.[0]?.Cmd.slice(-2)).toEqual(['--', 'whitelist list']);
    expect(execCreate.mock.calls[0]?.[0]?.Cmd.filter((arg: string) => arg === '--')).toHaveLength(
      1,
    );
  });

  it('rejects every non-read or malformed operation before inspecting or creating an exec', async () => {
    for (const bad of [
      { kind: 'whitelist.add', name: 'Alice' },
      { kind: 'kick', name: 'Alice' },
      { kind: 'roster.list', extra: 1 },
      { kind: 'ROSTER.LIST' },
      null,
    ]) {
      const result = await run(bad as unknown as PlayerReadOperation);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure).toEqual({ reason: 'unsupported', phase: 'not_started' });
      const view = verifyExecutionReceipt(result.receipt);
      expect(view?.phase).toBe('NEVER_INVOKED');
      expect(view?.startInvoked).toBe(false);
    }
    expect(containerInspections).not.toHaveBeenCalled();
    expect(execCreate).not.toHaveBeenCalled();
  });

  it('requires both mandatory start-edge callbacks and fails closed without an exec', async () => {
    const missingBefore = await service.executePlayerRead(
      target,
      { kind: 'roster.list' },
      {
        ...options(),
        beforeStart: undefined as unknown as () => Promise<void>,
      },
    );
    expect(missingBefore.ok).toBe(false);
    if (!missingBefore.ok) {
      expect(missingBefore.failure).toEqual({
        reason: 'authorization_unavailable',
        phase: 'not_started',
      });
      expect(verifyExecutionReceipt(missingBefore.receipt)?.phase).toBe('NEVER_INVOKED');
    }
    const missingGate = await service.executePlayerRead(
      target,
      { kind: 'roster.list' },
      {
        ...options(),
        assertStartAllowed: undefined as unknown as () => void,
      },
    );
    expect(missingGate.ok).toBe(false);
    expect(execCreate).not.toHaveBeenCalled();
  });

  it('rejects foreign, truncated, oversized, stderr and non-zero output without a snapshot', async () => {
    const cases: Array<{ payload: Buffer[]; exitCode: number; reason: string }> = [
      { payload: [frame(1, `Il y a 1 joueur${WRAPPER}`)], exitCode: 0, reason: 'malformed' },
      {
        payload: [frame(1, 'There are 1 of a max of 20 players online: Alice')],
        exitCode: 0,
        reason: 'malformed',
      },
      {
        payload: [
          frame(1, `There are 1 of a max of 20 players online: Alice${WRAPPER}`),
          frame(1, 'x'.repeat(PLAYER_READ_STDOUT_LIMIT_BYTES)),
        ],
        exitCode: 0,
        reason: 'malformed',
      },
      {
        payload: [frame(1, `There are 1 of a max of 20 players online: Alice${WRAPPER}`)],
        exitCode: 1,
        reason: 'rcon_failed',
      },
      {
        payload: [
          frame(1, `There are 1 of a max of 20 players online: Alice${WRAPPER}`),
          frame(2, 'stderr noise'),
        ],
        exitCode: 0,
        reason: 'rcon_failed',
      },
      {
        payload: [frame(1, 'There are no whitelisted players')],
        exitCode: 0,
        reason: 'malformed',
      },
      {
        payload: [frame(1, `There are 1 whitelisted player(s): Alice${WRAPPER}`)],
        exitCode: 0,
        reason: 'malformed',
      },
      {
        payload: [frame(1, `There are 2 of a max of 20 players online: Alice${WRAPPER}`)],
        exitCode: 0,
        reason: 'malformed',
      },
      {
        payload: [frame(1, `There are 1 of a max of 20 players online: Alice${WRAPPER}`)],
        exitCode: 124,
        reason: 'timeout',
      },
    ];
    for (const testCase of cases) {
      containerInspections.mockResolvedValue(makeRuntimeInspect());
      setExec({
        start: jest.fn().mockResolvedValue(makeStream(testCase.payload)),
        inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: testCase.exitCode }),
      });
      const result = await run({ kind: 'roster.list' });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.failure.reason).toBe(testCase.reason);
      expect(result.failure.phase).toBe('finished');
      expect(result).not.toHaveProperty('snapshot');
      expect(JSON.stringify(result)).not.toContain('Alice');
      expect(JSON.stringify(result)).not.toContain('stderr noise');
    }
  });

  it('rejects raw multiplex output above the 64 KiB player budget', async () => {
    const big = Buffer.alloc(128);
    const frames: Buffer[] = [];
    for (let index = 0; index < 600; index += 1) frames.push(frame(1, big));
    expect(frames.length * 136).toBeGreaterThan(PLAYER_READ_RAW_LIMIT_BYTES);
    setExec({
      start: jest.fn().mockResolvedValue(makeStream(frames)),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const result = await run({ kind: 'roster.list' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(['invalid_stream', 'malformed']).toContain(result.failure.reason);
    expect(result).not.toHaveProperty('snapshot');
  });

  it('gates the start edge synchronously and maps start-gate and drift failures', async () => {
    const gate = jest.fn(() => {
      throw new ConsoleStartGateError('session_expired');
    });
    setExec({
      start: jest
        .fn()
        .mockResolvedValue(
          makeStream([frame(1, `There are 0 of a max of 20 players online:${WRAPPER}`)]),
        ),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const denied = await run({ kind: 'roster.list' }, options({ assertStartAllowed: gate }));
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.failure).toEqual({ reason: 'session_expired', phase: 'not_started' });
      expect(verifyExecutionReceipt(denied.receipt)?.phase).toBe('NEVER_INVOKED');
    }
    expect(execStart).not.toHaveBeenCalled();
    const execCreationsAfterGate = execCreate.mock.calls.length;

    const enrollmentGate = jest.fn(() => {
      throw new ConsoleStartGateError('enrollment_expired');
    });
    const enrollmentDenied = await run(
      { kind: 'roster.list' },
      options({ assertStartAllowed: enrollmentGate }),
    );
    expect(enrollmentDenied.ok).toBe(false);
    if (!enrollmentDenied.ok) {
      expect(enrollmentDenied.failure).toEqual({
        reason: 'enrollment_expired',
        phase: 'not_started',
      });
      expect(verifyExecutionReceipt(enrollmentDenied.receipt)?.phase).toBe('NEVER_INVOKED');
    }
    expect(execStart).not.toHaveBeenCalled();
    const execCreationsAfterEnrollmentGate = execCreate.mock.calls.length;
    expect(execCreationsAfterEnrollmentGate).toBeGreaterThan(execCreationsAfterGate);

    containerInspections.mockResolvedValue(makeRuntimeInspect());
    setExec({
      start: jest
        .fn()
        .mockResolvedValue(
          makeStream([frame(1, `There are 0 of a max of 20 players online:${WRAPPER}`)]),
        ),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const mismatch = await run(
      { kind: 'roster.list' },
      options({ expectedRunIdentity: '2026-02-02T00:00:00.000000000Z' }),
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.failure).toEqual({ reason: 'target_changed', phase: 'not_started' });
    }
    expect(execCreate.mock.calls.length).toBe(execCreationsAfterEnrollmentGate);

    containerInspections
      .mockResolvedValueOnce(makeRuntimeInspect())
      .mockResolvedValueOnce(makeRuntimeInspect())
      .mockResolvedValueOnce(makeRuntimeInspect({ running: false }));
    setExec({
      start: jest
        .fn()
        .mockResolvedValue(
          makeStream([frame(1, `There are 0 of a max of 20 players online:${WRAPPER}`)]),
        ),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const postDrift = await run({ kind: 'roster.list' });
    expect(postDrift.ok).toBe(false);
    if (!postDrift.ok) {
      expect(postDrift.failure).toEqual({ reason: 'target_changed', phase: 'finished' });
    }
    expect(postDrift).not.toHaveProperty('snapshot');
  });

  it('reports unknown outcome when exec.start throws after the start edge', async () => {
    setExec({
      start: jest.fn().mockRejectedValue(new Error('start failed')),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const result = await run({ kind: 'roster.list' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.phase).toBe('unknown');
    const view = verifyExecutionReceipt(result.receipt);
    expect(view?.phase).toBe('OUTCOME_UNKNOWN');
    expect(view?.startInvoked).toBe(true);
  });
});
