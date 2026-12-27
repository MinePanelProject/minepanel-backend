/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { type ExtensionsBootSnapshot } from './extensions.config';
import {
  EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV,
  type ExtensionsMaintenanceEnvSource,
  ExtensionsMaintenanceError,
} from './extensions-maintenance';
import type { ExtensionsMaintenanceDrainResult } from './extensions-maintenance-runner';
import {
  acquireExtensionsWorkerGuard,
  EXTENSIONS_WORKER_ADVISORY_LOCK_KEY,
  EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS,
  EXTENSIONS_WORKER_DEFAULT_JITTER_MS,
  type ExtensionsWorkerCliIo,
  ExtensionsWorkerError,
  type ExtensionsWorkerLaneDependencies,
  type ExtensionsWorkerLaneResult,
  type ExtensionsWorkerRunInput,
  extensionsWorkerExitCode,
  extensionsWorkerSleep,
  extensionsWorkerUsage,
  parseExtensionsWorkerArgs,
  runExtensionsWorkerCli,
  runExtensionsWorkerLane,
} from './extensions-worker-cli';

const INSTALLATION_ID = 'worker-test-installation';

const baseEnv = (overrides: Readonly<Record<string, string | undefined>> = {}) => ({
  [EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]: `postgresql://owner:pw-sentinel-9f2@127.0.0.1:5432/db`,
  FS_DEPLOYMENT_ID: INSTALLATION_ID,
  SERVER_EXTENSIONS_CONTROL_DIR: '/var/lib/minepanel/extensions-v1/control',
  SERVER_EXTENSIONS_STATE_DIR: '/var/lib/minepanel/extensions-v1/state',
  MC_DATA_BIND_SOURCE: '/srv/mc-data',
  ...overrides,
});

const writesEnabledBoot = (): ExtensionsBootSnapshot => ({
  enabled: true,
  writesRequested: true,
  writesEnabled: true,
  controlDir: '/var/lib/minepanel/extensions-v1/control',
  warnings: [],
});

const writesDisabledBoot = (): ExtensionsBootSnapshot => ({
  enabled: false,
  writesRequested: false,
  writesEnabled: false,
  controlDir: null,
  warnings: [],
});

const drainResult = (
  overrides: Partial<ExtensionsMaintenanceDrainResult> = {},
): ExtensionsMaintenanceDrainResult => ({
  ok: true,
  verb: 'drain',
  examined: 0,
  succeeded: 0,
  failed: 0,
  ambiguous: 0,
  refused: 0,
  remaining: 0,
  watchdog: { examined: 0, failed: 0, ambiguous: 0 },
  results: [],
  ...overrides,
});

const laneResult = (
  overrides: Partial<ExtensionsWorkerLaneResult> = {},
): ExtensionsWorkerLaneResult => ({
  ok: true,
  verb: 'worker',
  passes: 1,
  examined: 0,
  succeeded: 0,
  failed: 0,
  ambiguous: 0,
  refused: 0,
  remaining: 0,
  watchdog: { examined: 0, failed: 0, ambiguous: 0 },
  stopped: 'max_passes',
  ...overrides,
});

interface Captured {
  readonly out: string[];
  readonly err: string[];
}

interface CaptureFixture {
  readonly io: ExtensionsWorkerCliIo;
  readonly captured: Captured;
}

const capture = (): CaptureFixture => {
  const captured: Captured = { out: [], err: [] };
  return {
    io: {
      out: (line) => captured.out.push(line),
      err: (line) => captured.err.push(line),
    },
    captured,
  };
};

interface LaneDouble {
  readonly deps: ExtensionsWorkerLaneDependencies;
  readonly runPass: jest.Mock;
  readonly acquire: jest.Mock;
  readonly release: jest.Mock;
  readonly sleep: jest.Mock;
}

const laneDouble = (
  input: {
    readonly passes?: readonly ExtensionsMaintenanceDrainResult[];
    readonly acquire?: 'acquired' | 'busy' | 'unavailable';
    readonly maxPasses?: number;
    readonly intervalMs?: number;
    readonly jitterMs?: number;
    readonly random?: () => number;
    readonly signal?: AbortSignal;
  } = {},
): LaneDouble => {
  const queue = [...(input.passes ?? [drainResult()])];
  const runPass = jest.fn(async () => {
    const next = queue.shift();
    if (next === undefined) return drainResult();
    return next;
  });
  const acquire = jest.fn(async () => input.acquire ?? 'acquired');
  const release = jest.fn(async () => undefined);
  const sleep = jest.fn(async () => undefined);
  const deps: ExtensionsWorkerLaneDependencies = {
    runPass,
    acquire,
    release,
    intervalMs: input.intervalMs ?? 1_000,
    jitterMs: input.jitterMs ?? 200,
    maxPasses: input.maxPasses ?? 0,
    signal: input.signal ?? new AbortController().signal,
    random: input.random ?? (() => 0),
    sleep,
  };
  return { deps, runPass, acquire, release, sleep };
};

describe('extensions worker argv parsing', () => {
  it('parses defaults, custom bounds and help', () => {
    expect(parseExtensionsWorkerArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseExtensionsWorkerArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseExtensionsWorkerArgs([])).toEqual({
      kind: 'run',
      options: {
        intervalMs: EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS,
        jitterMs: EXTENSIONS_WORKER_DEFAULT_JITTER_MS,
        limit: 4,
        maxPasses: 0,
      },
    });
    expect(
      parseExtensionsWorkerArgs([
        '--interval-ms',
        '500',
        '--jitter-ms',
        '0',
        '--limit',
        '16',
        '--passes',
        '3',
      ]),
    ).toEqual({
      kind: 'run',
      options: { intervalMs: 500, jitterMs: 0, limit: 16, maxPasses: 3 },
    });
    expect(parseExtensionsWorkerArgs(['--passes', '0'])).toEqual({
      kind: 'run',
      options: {
        intervalMs: EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS,
        jitterMs: EXTENSIONS_WORKER_DEFAULT_JITTER_MS,
        limit: 4,
        maxPasses: 0,
      },
    });
  });

  it('refuses malformed flags and out-of-range values with static reasons', () => {
    const cases: Array<[string[], string]> = [
      [['once'], 'invalid_flags'],
      [['--unknown', '1'], 'invalid_flags'],
      [['--limit', '2', '--limit', '2'], 'invalid_flags'],
      [['--limit'], 'invalid_flags'],
      [['--interval-ms', '99'], 'invalid_interval'],
      [['--interval-ms', '3600001'], 'invalid_interval'],
      [['--interval-ms', '0500'], 'invalid_interval'],
      [['--interval-ms', '500', '--jitter-ms', '501'], 'invalid_jitter'],
      [['--jitter-ms', '600001'], 'invalid_jitter'],
      [['--limit', '0'], 'invalid_limit'],
      [['--limit', '17'], 'invalid_limit'],
      [['--passes', '10000'], 'invalid_passes'],
      [['--passes', '-1'], 'invalid_passes'],
      [['--passes', '01'], 'invalid_passes'],
    ];
    for (const [argv, reason] of cases) {
      expect(parseExtensionsWorkerArgs(argv)).toEqual({ kind: 'usage', reason });
    }
  });

  it('keeps the worker advisory key distinct from the lifecycle fence', () => {
    expect(EXTENSIONS_WORKER_ADVISORY_LOCK_KEY).toBe(7333);
  });
});

describe('extensions worker lane loop', () => {
  it('caps the loop at maxPasses and accumulates bounded counters', async () => {
    const passes = [
      drainResult({
        examined: 2,
        succeeded: 1,
        failed: 1,
        remaining: 1,
        watchdog: { examined: 1, failed: 1, ambiguous: 0 },
      }),
      drainResult({
        examined: 1,
        failed: 1,
        remaining: 0,
        watchdog: { examined: 2, failed: 0, ambiguous: 2 },
      }),
      drainResult({ remaining: 0 }),
    ];
    const double = laneDouble({ passes, maxPasses: 3, intervalMs: 1_000, jitterMs: 0 });
    const result = await runExtensionsWorkerLane(double.deps);
    expect(result).toEqual({
      ok: true,
      verb: 'worker',
      passes: 3,
      examined: 3,
      succeeded: 1,
      failed: 2,
      ambiguous: 0,
      refused: 0,
      remaining: 0,
      watchdog: { examined: 3, failed: 1, ambiguous: 2 },
      stopped: 'max_passes',
    });
    expect(double.runPass).toHaveBeenCalledTimes(3);
    expect(double.sleep).toHaveBeenCalledTimes(2);
    expect(double.sleep.mock.calls[0]).toEqual([1_000, expect.any(AbortSignal)]);
    expect(double.release).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toMatch(/sha256|digest|bytes|path|token|password/i);
  });

  it('sleeps interval plus bounded jitter between passes even when idle', async () => {
    const idle = drainResult();
    const double = laneDouble({
      passes: [idle, idle, idle],
      maxPasses: 3,
      intervalMs: 1_000,
      jitterMs: 500,
      random: (() => {
        const samples = [0, 0.999999, 0.5];
        return () => samples.shift() ?? 0;
      })(),
    });
    const result = await runExtensionsWorkerLane(double.deps);
    expect(result.passes).toBe(3);
    expect(result.examined).toBe(0);
    expect(double.sleep.mock.calls.map((call) => call[0])).toEqual([1_000, 1_500]);
    const clamped = laneDouble({
      passes: [idle, idle],
      maxPasses: 2,
      intervalMs: 1_000,
      jitterMs: 500,
      random: () => 4,
    });
    await runExtensionsWorkerLane(clamped.deps);
    expect(clamped.sleep.mock.calls[0]?.[0]).toBe(1_000);
  });

  it('settles the in-flight pass after abort and never starts another pass', async () => {
    const controller = new AbortController();
    const double = laneDouble({ maxPasses: 0, signal: controller.signal });
    double.runPass.mockImplementation(async () => {
      controller.abort();
      return drainResult({ examined: 1, succeeded: 1 });
    });
    const result = await runExtensionsWorkerLane(double.deps);
    expect(result).toMatchObject({
      passes: 1,
      examined: 1,
      succeeded: 1,
      stopped: 'signal',
    });
    expect(double.runPass).toHaveBeenCalledTimes(1);
    expect(double.sleep).not.toHaveBeenCalled();
    expect(double.release).toHaveBeenCalledTimes(1);
  });

  it('stops before the first pass when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const double = laneDouble({ signal: controller.signal, acquire: 'acquired' });
    const result = await runExtensionsWorkerLane(double.deps);
    expect(result).toMatchObject({ passes: 0, stopped: 'signal' });
    expect(double.runPass).not.toHaveBeenCalled();
    expect(double.release).toHaveBeenCalledTimes(1);
  });

  it('refuses a busy or unavailable single-instance guard before any pass', async () => {
    const busy = laneDouble({ acquire: 'busy' });
    await expect(runExtensionsWorkerLane(busy.deps)).rejects.toMatchObject({
      refusal: 'WORKER_ALREADY_RUNNING',
      exitCode: 3,
    });
    expect(busy.runPass).not.toHaveBeenCalled();
    expect(busy.release).not.toHaveBeenCalled();
    const unavailable = laneDouble({ acquire: 'unavailable' });
    await expect(runExtensionsWorkerLane(unavailable.deps)).rejects.toMatchObject({
      refusal: 'DATABASE_UNAVAILABLE',
      exitCode: 5,
    });
    expect(unavailable.runPass).not.toHaveBeenCalled();
  });

  it('releases the guard when a pass throws and propagates the failure', async () => {
    const double = laneDouble({ maxPasses: 3 });
    double.runPass.mockRejectedValueOnce(new ExtensionsMaintenanceError('DATABASE_UNAVAILABLE'));
    await expect(runExtensionsWorkerLane(double.deps)).rejects.toMatchObject({
      refusal: 'DATABASE_UNAVAILABLE',
      exitCode: 5,
    });
    expect(double.release).toHaveBeenCalledTimes(1);
    expect(double.sleep).not.toHaveBeenCalled();
  });

  it('abort-aware sleep resolves on abort and never complains about a missing URL guard', async () => {
    const controller = new AbortController();
    const waiting = extensionsWorkerSleep(60_000, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
    await expect(extensionsWorkerSleep(5, controller.signal)).resolves.toBeUndefined();
    const guard = await acquireExtensionsWorkerGuard('   ');
    expect(guard.kind).toBe('unavailable');
    await expect(guard.release()).resolves.toBeUndefined();
  });
});

describe('extensions worker CLI', () => {
  const runWorker = (result: ExtensionsWorkerLaneResult = laneResult()) =>
    jest.fn(async (_input: ExtensionsWorkerRunInput) => result);

  it('prints usage on --help and refuses malformed argv with exit 2', async () => {
    const help = capture();
    expect(await runExtensionsWorkerCli(['--help'], help.io, { env: {} })).toBe(0);
    expect(help.captured.out[0]).toBe(extensionsWorkerUsage());
    const bad = capture();
    expect(await runExtensionsWorkerCli(['--limit', '0'], bad.io, { env: {} })).toBe(2);
    expect(JSON.parse(bad.captured.err[0] ?? '{}')).toEqual({
      ok: false,
      refusal: 'USAGE',
      reason: 'invalid_limit',
    });
    expect(bad.captured.out).toEqual([]);
  });

  it('refuses WRITES_DISABLED (exit 4) before any config or worker call', async () => {
    const worker = runWorker();
    const { io, captured } = capture();
    const code = await runExtensionsWorkerCli([], io, {
      env: baseEnv({
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
      }),
      resolveBoot: writesDisabledBoot,
      runWorker: worker,
    });
    expect(code).toBe(4);
    expect(worker).not.toHaveBeenCalled();
    expect(JSON.parse(captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'worker',
      refusal: 'WRITES_DISABLED',
    });
    expect(captured.out).toEqual([]);
  });

  it('refuses missing or invalid configuration before the worker loop', async () => {
    const missingWorker = runWorker();
    const missing = capture();
    const missingCode = await runExtensionsWorkerCli([], missing.io, {
      env: {},
      resolveBoot: writesEnabledBoot,
      runWorker: missingWorker,
    });
    expect(missingCode).toBe(3);
    expect(missingWorker).not.toHaveBeenCalled();
    expect(JSON.parse(missing.captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'worker',
      refusal: 'CONFIG_REQUIRED',
    });
    const invalidWorker = runWorker();
    const invalid = capture();
    const invalidCode = await runExtensionsWorkerCli([], invalid.io, {
      env: baseEnv({ [EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]: 'not-a-url' }),
      resolveBoot: writesEnabledBoot,
      runWorker: invalidWorker,
    });
    expect(invalidCode).toBe(3);
    expect(invalidWorker).not.toHaveBeenCalled();
    expect(JSON.parse(invalid.captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'worker',
      refusal: 'CONFIG_INVALID',
    });
  });

  it('runs the lane with parsed options and prints one bounded JSON line', async () => {
    const worker = runWorker(laneResult({ passes: 2, examined: 1, succeeded: 1 }));
    const { io, captured } = capture();
    const controller = new AbortController();
    const code = await runExtensionsWorkerCli(
      ['--interval-ms', '500', '--jitter-ms', '0', '--limit', '3', '--passes', '2'],
      io,
      {
        env: baseEnv(),
        resolveBoot: writesEnabledBoot,
        signal: controller.signal,
        runWorker: worker,
      },
    );
    expect(code).toBe(0);
    expect(captured.out).toHaveLength(1);
    expect(captured.err).toEqual([]);
    const output = JSON.parse(captured.out[0] ?? '{}');
    expect(output).toMatchObject({
      ok: true,
      verb: 'worker',
      passes: 2,
      examined: 1,
      succeeded: 1,
      stopped: 'max_passes',
    });
    expect(JSON.stringify(output)).not.toMatch(/sha256|digest|bytes|path|token|password/i);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(worker.mock.calls[0]?.[0]).toMatchObject({
      options: { intervalMs: 500, jitterMs: 0, limit: 3, maxPasses: 2 },
      signal: controller.signal,
    });
  });

  it('maps typed refusals and unexpected errors to exit codes without leaking env', async () => {
    const cases: Array<[Error, number, string]> = [
      [new ExtensionsWorkerError('WORKER_ALREADY_RUNNING'), 3, 'WORKER_ALREADY_RUNNING'],
      [new ExtensionsWorkerError('DATABASE_UNAVAILABLE'), 5, 'DATABASE_UNAVAILABLE'],
      [
        new ExtensionsMaintenanceError('DATABASE_ROLE_INSUFFICIENT'),
        3,
        'DATABASE_ROLE_INSUFFICIENT',
      ],
      [new Error('boom'), 5, 'UNKNOWN'],
    ];
    for (const [error, exitCode, refusal] of cases) {
      const { io, captured } = capture();
      const code = await runExtensionsWorkerCli([], io, {
        env: baseEnv(),
        resolveBoot: writesEnabledBoot,
        runWorker: async () => {
          throw error;
        },
      });
      expect(code).toBe(exitCode);
      expect(JSON.parse(captured.err[0] ?? '{}')).toEqual({
        ok: false,
        verb: 'worker',
        refusal,
      });
      expect(captured.err.join('\n')).not.toContain('pw-sentinel-9f2');
      expect(captured.err.join('\n')).not.toContain('/var/lib/minepanel');
      expect(captured.out).toEqual([]);
    }
    expect(extensionsWorkerExitCode('WORKER_ALREADY_RUNNING')).toBe(3);
    expect(extensionsWorkerExitCode('DATABASE_UNAVAILABLE')).toBe(5);
  });

  it('accepts an injected env source for resolver tests', () => {
    const envRecord = baseEnv();
    const source: ExtensionsMaintenanceEnvSource = {
      get: (key: string) =>
        key === EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV
          ? envRecord[EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]
          : undefined,
    };
    expect(source.get(EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV)).toContain('pw-sentinel-9f2');
  });
});
