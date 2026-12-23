import { PassThrough, type Readable } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { deferred } from 'src/common/deferred';
import { ConsoleAdmissionError, ConsoleStartGateError } from 'src/console/console.errors';
import type {
  ConsoleCommand,
  ConsoleTarget,
  ConsoleTransportOptions,
  TransportResult,
} from 'src/console/console.types';
import type { ExecutionTicket } from 'src/servers/execution-receipt';
import { verifyExecutionReceipt } from 'src/servers/execution-receipt';
import { DOCKERODE } from './docker.constants';
import { DockerService } from './docker.service';

const target: ConsoleTarget = { serverId: 'server-uuid-1', localContainerId: 'container-id-1' };

const frame = (type: number, payload: Buffer | string): Buffer => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

const containerInspect = (overrides?: {
  id?: string;
  managed?: string;
  serverId?: string;
  running?: boolean;
  paused?: boolean;
  restarting?: boolean;
}) => ({
  Id: overrides?.id ?? target.localContainerId,
  Config: {
    Labels: {
      'minepanel.managed': overrides?.managed ?? 'true',
      'minepanel.server-id': overrides?.serverId ?? target.serverId,
    },
    Env: ['SECRET_SHOULD_NOT_LEAK=1'],
  },
  State: {
    Running: overrides?.running ?? true,
    Paused: overrides?.paused ?? false,
    Restarting: overrides?.restarting ?? false,
    StartedAt: '2026-01-01T00:00:00.000Z',
  },
});

const statusError = (statusCode: number): Error =>
  Object.assign(new Error(`docker status ${statusCode}`), { statusCode });

const daemonError = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED /var/run/docker.sock'), {
    code: 'ECONNREFUSED',
  });

const makeStream = (chunks: Buffer[]): PassThrough => {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return stream;
};

describe('DockerService console transport', () => {
  let service: DockerService;
  let containerInspections: jest.Mock;
  let execCreate: jest.Mock;
  let execStart: jest.Mock;
  let execTerminalInspect: jest.Mock;
  let controller: AbortController;

  const makeTicket = (): ExecutionTicket => ({
    serverId: target.serverId,
    lane: 'console',
    generation: 1,
    ownerEpoch: null,
    deadline: 1_000_000,
    signal: controller.signal,
  });

  const options = (overrides?: Partial<ConsoleTransportOptions>): ConsoleTransportOptions => ({
    signal: controller.signal,
    stdoutLimitBytes: 16 * 1024,
    beforeStart: jest.fn().mockResolvedValue(undefined),
    assertStartAllowed: jest.fn(),
    ticket: makeTicket(),
    ...overrides,
  });

  const run = (
    command: ConsoleCommand,
    transportOptions?: ConsoleTransportOptions,
  ): Promise<TransportResult> =>
    service.executeConsole(target, command, transportOptions ?? options());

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
    containerInspections = jest.fn().mockResolvedValue(containerInspect());
    execCreate = jest.fn();
    const container = {
      inspect: containerInspections,
      exec: execCreate,
    };
    const fakeDocker = { getContainer: jest.fn(() => container) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DockerService,
        { provide: DOCKERODE, useValue: fakeDocker },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<DockerService>(DockerService);
  });

  it('inspects the managed target, creates the exact argv, waits beforeStart and returns sanitized stdout', async () => {
    const beforeStart = jest.fn().mockResolvedValue(undefined);
    const stream = makeStream([frame(1, 'There are 0 players online.\n\x1b[0m')]);
    setExec({
      start: jest.fn().mockResolvedValue(stream),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });

    const result = await run({ verb: 'list' }, options({ beforeStart }));

    expect(result).toMatchObject({
      ok: true,
      value: { output: 'There are 0 players online.\n', truncated: false },
    });
    expect(containerInspections).toHaveBeenCalledWith({
      abortSignal: expect.any(AbortSignal),
    });
    expect(execCreate).toHaveBeenCalledTimes(1);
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
    const cmd = execOptions?.Cmd;
    expect(cmd).toHaveLength(10);
    expect(cmd?.[8]).toBe('--');
    expect(cmd?.filter((arg: string) => arg === '--')).toHaveLength(1);
    expect(cmd?.[9]).not.toBe('');
    expect(beforeStart).toHaveBeenCalledTimes(1);
    expect(execStart).toHaveBeenCalledWith({
      Detach: false,
      Tty: false,
      abortSignal: expect.any(AbortSignal),
    });
    expect(execTerminalInspect).toHaveBeenCalledWith({
      abortSignal: expect.any(AbortSignal),
    });
    expect(stream.destroyed).toBe(true);
  });

  it('passes the say text verbatim as the single argument after --', async () => {
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });

    await run({ verb: 'say', text: 'Hello 👋 Mondo' });

    // SAFETY: The fixture tests the exact argv array passed to container.exec by the transport.
    const cmd = execCreate.mock.calls[0]?.[0]?.Cmd as string[];
    expect(cmd.at(-1)).toBe('say Hello 👋 Mondo');
    expect(cmd.at(-2)).toBe('--');
  });

  it.each([
    ['wrong container id', containerInspect({ id: 'other-container' })],
    ['missing managed label', containerInspect({ managed: 'false' })],
    ['wrong server label', containerInspect({ serverId: 'other-server' })],
    ['not running', containerInspect({ running: false })],
    ['paused', containerInspect({ paused: true })],
    ['restarting', containerInspect({ restarting: true })],
  ])('rejects %s before exec create and before beforeStart', async (_name, inspected) => {
    containerInspections.mockResolvedValue(inspected);
    const beforeStart = jest.fn();
    const result = await run({ verb: 'list' }, options({ beforeStart }));
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'target_changed', phase: 'not_started' },
    });
    expect(execCreate).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
  });

  it('maps inspect 404 to target_changed and daemon failures to daemon_unavailable', async () => {
    containerInspections.mockRejectedValueOnce(statusError(404));
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'target_changed', phase: 'not_started' },
    });

    containerInspections.mockRejectedValueOnce(daemonError());
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'daemon_unavailable', phase: 'not_started' },
    });

    containerInspections.mockRejectedValueOnce(statusError(503));
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'daemon_unavailable', phase: 'not_started' },
    });
    expect(execCreate).not.toHaveBeenCalled();
  });

  it('maps Docker 404/409 from exec create to not_started and from exec start to unknown', async () => {
    for (const statusCode of [404, 409]) {
      execCreate.mockRejectedValueOnce(statusError(statusCode));
      await expect(run({ verb: 'list' })).resolves.toMatchObject({
        ok: false,
        failure: { reason: 'target_changed', phase: 'not_started' },
      });

      setExec({
        start: jest.fn().mockRejectedValue(statusError(statusCode)),
        inspect: jest.fn(),
      });
      await expect(run({ verb: 'list' })).resolves.toMatchObject({
        ok: false,
        failure: { reason: 'target_changed', phase: 'unknown' },
      });
      expect(execStart).toHaveBeenCalledTimes(1);
    }
  });

  it('maps a daemon 500 on exec start to target_changed unknown for cooldown, while exec create stays not_started', async () => {
    setExec({
      start: jest.fn().mockRejectedValue(statusError(500)),
      inspect: jest.fn(),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'target_changed', phase: 'unknown' },
    });
    expect(execStart).toHaveBeenCalledTimes(1);

    execCreate.mockRejectedValueOnce(statusError(500));
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'target_changed', phase: 'not_started' },
    });
  });

  it('propagates a beforeStart error untouched and never calls exec.start', async () => {
    setExec({ start: jest.fn(), inspect: jest.fn() });
    const admissionError = new ConsoleAdmissionError('audit_unavailable');
    const beforeStart = jest.fn().mockRejectedValue(admissionError);

    await expect(run({ verb: 'list' }, options({ beforeStart }))).rejects.toBe(admissionError);
    expect(execStart).not.toHaveBeenCalled();
    expect(execTerminalInspect).not.toHaveBeenCalled();
  });

  it('waits for beforeStart before starting exec', async () => {
    const gate = deferred<void>();
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const execution = run({ verb: 'list' }, options({ beforeStart: () => gate.promise }));
    await Promise.resolve();
    await Promise.resolve();
    expect(execCreate).toHaveBeenCalledTimes(1);
    expect(execStart).not.toHaveBeenCalled();
    gate.resolve();
    await expect(execution).resolves.toMatchObject({
      ok: true,
      value: { output: 'ok\n', truncated: false },
    });
    expect(execStart).toHaveBeenCalledTimes(1);
  });

  it('returns timeout not_started without start when the deadline expires after beforeStart', async () => {
    setExec({ start: jest.fn(), inspect: jest.fn() });
    const result = await run(
      { verb: 'list' },
      options({
        beforeStart: async () => {
          controller.abort();
        },
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'timeout', phase: 'not_started' },
    });
    expect(execStart).not.toHaveBeenCalled();
  });

  it('returns timeout not_started when aborted during inspect and ignores the late resolution', async () => {
    const inspection = deferred<ReturnType<typeof containerInspect>>();
    containerInspections.mockReturnValueOnce(inspection.promise);
    const execution = run({ verb: 'list' });
    await Promise.resolve();
    controller.abort();
    await expect(execution).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'timeout', phase: 'not_started' },
    });
    inspection.resolve(containerInspect());
    await Promise.resolve();
    expect(execCreate).not.toHaveBeenCalled();
  });

  it('destroys a stream returned after the deadline and returns timeout unknown', async () => {
    const starting = deferred<Readable>();
    setExec({
      start: jest.fn().mockReturnValue(starting.promise),
      inspect: jest.fn(),
    });
    const execution = run({ verb: 'list' });
    for (let attempt = 0; attempt < 20 && execStart.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(execStart).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(execution).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'timeout', phase: 'unknown' },
    });

    const lateStream = new PassThrough();
    starting.resolve(lateStream);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateStream.destroyed).toBe(true);
  });

  it('maps clean end plus exec inspect exit codes and output validation', async () => {
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, '\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: true,
      value: { output: '\n', truncated: false },
    });

    setExec({
      start: jest.fn().mockResolvedValue(makeStream([])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'rcon_failed', phase: 'finished' },
    });

    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n'), frame(2, 'stderr')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'rcon_failed', phase: 'finished' },
    });

    setExec({
      start: jest
        .fn()
        .mockResolvedValue(
          makeStream([frame(1, 'Weird. This response is for another request.\n')]),
        ),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'rcon_failed', phase: 'finished' },
    });

    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'error\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 1 }),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'rcon_failed', phase: 'finished' },
    });

    for (const exitCode of [124, 137]) {
      setExec({
        start: jest.fn().mockResolvedValue(makeStream([frame(1, 'slow\n')])),
        inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: exitCode }),
      });
      await expect(run({ verb: 'list' })).resolves.toMatchObject({
        ok: false,
        failure: { reason: 'timeout', phase: 'finished' },
      });
    }
  });

  it('treats missing terminal inspect evidence as unknown outcome', async () => {
    for (const inspected of [
      { Running: true, ExitCode: 0 },
      { Running: false, ExitCode: null },
      { Running: false },
      {},
    ]) {
      setExec({
        start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
        inspect: jest.fn().mockResolvedValue(inspected),
      });
      await expect(run({ verb: 'list' })).resolves.toMatchObject({
        ok: false,
        failure: { reason: 'rcon_failed', phase: 'unknown' },
      });
    }

    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockRejectedValue(statusError(503)),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'daemon_unavailable', phase: 'unknown' },
    });
  });

  it('rejects incomplete framing, close before end and stream errors as invalid_stream unknown', async () => {
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'partial').subarray(0, 10)])),
      inspect: jest.fn(),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'invalid_stream', phase: 'unknown' },
    });

    const earlyClose = new PassThrough();
    setExec({
      start: jest.fn().mockResolvedValue(earlyClose),
      inspect: jest.fn(),
    });
    setTimeout(() => earlyClose.destroy(), 0);
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'invalid_stream', phase: 'unknown' },
    });

    const errored = new PassThrough();
    setExec({
      start: jest.fn().mockResolvedValue(errored),
      inspect: jest.fn(),
    });
    setTimeout(() => errored.emit('error', new Error('stream boom')), 0);
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'invalid_stream', phase: 'unknown' },
    });
  });

  it('aborts an in-flight stream at the deadline and destroys it', async () => {
    const pending = new PassThrough();
    setExec({
      start: jest.fn().mockResolvedValue(pending),
      inspect: jest.fn(),
    });
    const execution = run({ verb: 'list' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(execution).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'timeout', phase: 'unknown' },
    });
    expect(pending.destroyed).toBe(true);
  });

  it('rejects streams over the raw budget as invalid_stream unknown', async () => {
    const huge = Buffer.alloc(1024 * 1024 + 1, 0x61);
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, huge)])),
      inspect: jest.fn(),
    });
    await expect(run({ verb: 'list' })).resolves.toMatchObject({
      ok: false,
      failure: { reason: 'invalid_stream', phase: 'unknown' },
    });
  });

  it('rejects post-confirmation runtime drift before exec.start with a never-invoked receipt', async () => {
    const original = containerInspect();
    containerInspections.mockResolvedValueOnce(original).mockResolvedValueOnce({
      ...original,
      State: { ...original.State, StartedAt: '2026-01-02T00:00:00.000Z' },
    });
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const result = await run({ verb: 'list' });
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'target_changed', phase: 'not_started' },
    });
    expect(containerInspections).toHaveBeenCalledTimes(2);
    expect(execStart).not.toHaveBeenCalled();
    if (result.ok) throw new Error('expected refused console transport');
    expect(verifyExecutionReceipt(result.receipt)).toMatchObject({
      phase: 'NEVER_INVOKED',
      startInvoked: false,
    });
  });

  it.each([
    ['stale_authorization', 'authorization_stale'],
    ['session_expired', 'session_expired'],
    ['unavailable', 'authorization_unavailable'],
  ] as const)('turns a synchronous start-gate denial %s into not_started without exec.start', async (gateReason, transportReason) => {
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const assertStartAllowed = jest.fn(() => {
      throw new ConsoleStartGateError(gateReason);
    });
    const result = await run({ verb: 'list' }, options({ assertStartAllowed }));
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: transportReason, phase: 'not_started' },
    });
    expect(assertStartAllowed).toHaveBeenCalledTimes(1);
    expect(execStart).not.toHaveBeenCalled();
  });

  it('issues opaque receipts bound to the ticket, run, exec id and inspection sequence', async () => {
    const ticket = makeTicket();
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const result = await run({ verb: 'list' }, options({ ticket }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected successful console transport');
    expect(verifyExecutionReceipt(result.receipt)).toMatchObject({
      ticket,
      serverId: target.serverId,
      generation: 1,
      ownerEpoch: null,
      runIdentity: '2026-01-01T00:00:00.000Z',
      execId: 'exec-1',
      inspectionSequence: 1,
      phase: 'EXIT_CONFIRMED',
      startInvoked: true,
      exitCode: 0,
    });
    expect(verifyExecutionReceipt({ ...result.receipt })).toBeNull();
  });

  it('fails closed without creating or starting an exec when the start-edge gate is omitted', async () => {
    setExec({
      start: jest.fn().mockResolvedValue(makeStream([frame(1, 'ok\n')])),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const incomplete: Partial<ConsoleTransportOptions> = { ...options() };
    delete incomplete.assertStartAllowed;
    // SAFETY: The fixture deliberately hands the transport a cast object missing
    // the mandatory callback to prove the runtime fail-closed guard.
    const result = await run({ verb: 'list' }, incomplete as ConsoleTransportOptions);
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'authorization_unavailable', phase: 'not_started' },
    });
    expect(containerInspections).not.toHaveBeenCalled();
    expect(execCreate).not.toHaveBeenCalled();
    expect(execStart).not.toHaveBeenCalled();
    if (result.ok) throw new Error('expected refused console transport');
    expect(verifyExecutionReceipt(result.receipt)).toMatchObject({
      phase: 'NEVER_INVOKED',
      startInvoked: false,
    });
  });

  it('calls assertStartAllowed synchronously before exec.start and denies on throw', async () => {
    const order: string[] = [];
    setExec({
      start: jest.fn().mockImplementation(async () => {
        order.push('start');
        return makeStream([frame(1, 'ok\n')]);
      }),
      inspect: jest.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
    });
    const assertStartAllowed = jest.fn(() => {
      order.push('gate');
    });
    const ok = await run({ verb: 'list' }, options({ assertStartAllowed }));
    expect(ok.ok).toBe(true);
    expect(assertStartAllowed).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['gate', 'start']);

    assertStartAllowed.mockImplementation(() => {
      throw new Error('gate closed');
    });
    const denied = await run({ verb: 'list' }, options({ assertStartAllowed }));
    expect(denied).toMatchObject({
      ok: false,
      failure: { reason: 'authorization_unavailable', phase: 'not_started' },
    });
    expect(execStart).toHaveBeenCalledTimes(1);
  });
});
