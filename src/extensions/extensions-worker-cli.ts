/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import { NestFactory } from '@nestjs/core';
import postgres from 'postgres';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type ExtensionsBootSnapshot } from './extensions.config';
import { ExtensionsEffectService } from './extensions-effect.service';
import {
  EXTENSIONS_MAINTENANCE_DEFAULT_DRAIN_BATCH,
  EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH,
  type ExtensionsMaintenanceEnv,
  type ExtensionsMaintenanceEnvSource,
  ExtensionsMaintenanceError,
  resolveExtensionsMaintenanceBoot,
  resolveExtensionsMaintenanceEnv,
} from './extensions-maintenance';
import {
  buildExtensionsDrainDependencies,
  buildExtensionsMaintenanceModule,
} from './extensions-maintenance-cli';
import {
  assertExtensionsMaintenanceDatabaseRole,
  type ExtensionsDrainWatchdogSummary,
  type ExtensionsMaintenanceDrainResult,
  runExtensionsDurableDrain,
} from './extensions-maintenance-runner';
import { ExtensionsWorkerService } from './extensions-worker.service';

/**
 * Long-lived host worker process for Item 14 (design §6 worker lane). It is a
 * bounded loop over the landed durable drain + watchdog pass: one pass per
 * interval, no queue and no second state machine. While the effective write
 * path is not installed it refuses `WRITES_DISABLED` before any DB/Docker work,
 * exactly like the operator `drain`.
 */
export const EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS = 5_000;
export const EXTENSIONS_WORKER_DEFAULT_JITTER_MS = 1_000;
export const EXTENSIONS_WORKER_MIN_INTERVAL_MS = 100;
export const EXTENSIONS_WORKER_MAX_INTERVAL_MS = 3_600_000;
export const EXTENSIONS_WORKER_MAX_JITTER_MS = 600_000;
export const EXTENSIONS_WORKER_MAX_PASSES = 9_999;
/** Dedicated session advisory lock key for the single host worker lane. */
export const EXTENSIONS_WORKER_ADVISORY_LOCK_KEY = 7333;

export const EXTENSIONS_WORKER_REFUSALS = [
  'WORKER_ALREADY_RUNNING',
  'DATABASE_UNAVAILABLE',
] as const;
export type ExtensionsWorkerRefusal = (typeof EXTENSIONS_WORKER_REFUSALS)[number];

export const extensionsWorkerExitCode = (refusal: ExtensionsWorkerRefusal): number =>
  refusal === 'WORKER_ALREADY_RUNNING' ? 3 : 5;

export class ExtensionsWorkerError extends Error {
  readonly refusal: ExtensionsWorkerRefusal;
  readonly exitCode: number;

  constructor(refusal: ExtensionsWorkerRefusal) {
    super(refusal);
    this.name = 'ExtensionsWorkerError';
    this.refusal = refusal;
    this.exitCode = extensionsWorkerExitCode(refusal);
  }
}

export interface ExtensionsWorkerOptions {
  readonly intervalMs: number;
  readonly jitterMs: number;
  readonly limit: number;
  /** 0 runs until SIGTERM/SIGINT; any positive value bounds the loop. */
  readonly maxPasses: number;
}

export type ExtensionsWorkerParse =
  | { readonly kind: 'run'; readonly options: ExtensionsWorkerOptions }
  | { readonly kind: 'help' }
  | { readonly kind: 'usage'; readonly reason: string };

const WORKER_FLAGS = ['interval-ms', 'jitter-ms', 'limit', 'passes'] as const;

const parseFlagValues = (
  argv: readonly string[],
):
  | { readonly ok: true; readonly values: Readonly<Record<string, string>> }
  | { readonly ok: false } => {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (!token.startsWith('--') || token.length <= 2) return { ok: false };
    const name = token.slice(2);
    if (!WORKER_FLAGS.some((flag) => flag === name)) return { ok: false };
    if (Object.hasOwn(values, name)) return { ok: false };
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) return { ok: false };
    values[name] = value;
    index += 1;
  }
  return { ok: true, values: Object.freeze(values) };
};

const parseBoundedInteger = (raw: string, min: number, max: number): number | null => {
  if (!/^[0-9]{1,7}$/u.test(raw)) return null;
  if (raw.length > 1 && raw.startsWith('0')) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
};

/**
 * Parses the worker CLI argv. Shape/value errors are usage refusals (exit 2)
 * and never touch the database, Docker or filesystem.
 */
export const parseExtensionsWorkerArgs = (argv: readonly string[]): ExtensionsWorkerParse => {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { kind: 'help' };
  }
  const parsed = parseFlagValues(argv);
  if (!parsed.ok) return { kind: 'usage', reason: 'invalid_flags' };
  const values = parsed.values;
  const rawInterval = values['interval-ms'];
  const intervalMs =
    rawInterval === undefined
      ? EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS
      : parseBoundedInteger(
          rawInterval,
          EXTENSIONS_WORKER_MIN_INTERVAL_MS,
          EXTENSIONS_WORKER_MAX_INTERVAL_MS,
        );
  if (intervalMs === null) return { kind: 'usage', reason: 'invalid_interval' };
  const rawJitter = values['jitter-ms'];
  const jitterMs =
    rawJitter === undefined
      ? EXTENSIONS_WORKER_DEFAULT_JITTER_MS
      : parseBoundedInteger(rawJitter, 0, EXTENSIONS_WORKER_MAX_JITTER_MS);
  if (jitterMs === null || jitterMs > intervalMs) {
    return { kind: 'usage', reason: 'invalid_jitter' };
  }
  const rawLimit = values.limit;
  const limit =
    rawLimit === undefined
      ? EXTENSIONS_MAINTENANCE_DEFAULT_DRAIN_BATCH
      : parseBoundedInteger(rawLimit, 1, EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH);
  if (limit === null) return { kind: 'usage', reason: 'invalid_limit' };
  const rawPasses = values.passes;
  const maxPasses =
    rawPasses === undefined ? 0 : parseBoundedInteger(rawPasses, 0, EXTENSIONS_WORKER_MAX_PASSES);
  if (maxPasses === null) return { kind: 'usage', reason: 'invalid_passes' };
  return { kind: 'run', options: { intervalMs, jitterMs, limit, maxPasses } };
};

export const extensionsWorkerUsage = (): string =>
  [
    'usage: bun run extensions:worker [flags]',
    `  --interval-ms <${EXTENSIONS_WORKER_MIN_INTERVAL_MS}..${EXTENSIONS_WORKER_MAX_INTERVAL_MS}>   delay between drain passes (default ${EXTENSIONS_WORKER_DEFAULT_INTERVAL_MS})`,
    `  --jitter-ms <0..${EXTENSIONS_WORKER_MAX_JITTER_MS}>     extra per-pass jitter, at most the interval (default ${EXTENSIONS_WORKER_DEFAULT_JITTER_MS})`,
    `  --limit <1..${EXTENSIONS_MAINTENANCE_MAX_DRAIN_BATCH}>              drain batch limit per pass (default ${EXTENSIONS_MAINTENANCE_DEFAULT_DRAIN_BATCH})`,
    `  --passes <0..${EXTENSIONS_WORKER_MAX_PASSES}>             stop after N passes, 0 = until signal (default 0)`,
    'Environment: EXTENSIONS_MAINTENANCE_DATABASE_URL, FS_DEPLOYMENT_ID,',
    '  SERVER_EXTENSIONS_CONTROL_DIR, SERVER_EXTENSIONS_STATE_DIR, MC_DATA_BIND_SOURCE',
    '  (or MC_DATA_PATH); requires the effective extension write path enabled.',
    'SIGTERM/SIGINT stops after the in-flight pass settles. Single-instance via a',
    'session advisory lock: a second worker exits WORKER_ALREADY_RUNNING.',
  ].join('\n');

export type ExtensionsWorkerGuardState = 'acquired' | 'busy' | 'unavailable';

export interface ExtensionsWorkerGuard {
  readonly kind: ExtensionsWorkerGuardState;
  readonly release: () => Promise<void>;
}

const noopRelease = async (): Promise<void> => undefined;

/**
 * Single-instance host guard: a PostgreSQL session advisory lock on a
 * dedicated connection held for the worker lifetime. A second process gets
 * `busy` and exits with the typed `WORKER_ALREADY_RUNNING` refusal. The lock
 * is released on graceful shutdown and automatically dropped if the process
 * dies, so a restart can resume once the old session is gone.
 */
export const acquireExtensionsWorkerGuard = async (
  databaseUrl: string,
): Promise<ExtensionsWorkerGuard> => {
  if (databaseUrl.trim().length === 0) {
    return { kind: 'unavailable', release: noopRelease };
  }
  let client: postgres.Sql | null = null;
  try {
    client = postgres(databaseUrl, { max: 1, connect_timeout: 5, onnotice: () => {} });
    const rows = await client<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_lock(${EXTENSIONS_WORKER_ADVISORY_LOCK_KEY}::bigint) AS acquired
    `;
    if (rows[0]?.acquired !== true) {
      await client.end({ timeout: 5 }).catch(() => undefined);
      return { kind: 'busy', release: noopRelease };
    }
    const held = client;
    client = null;
    return {
      kind: 'acquired',
      release: async () => {
        await held`SELECT pg_advisory_unlock(${EXTENSIONS_WORKER_ADVISORY_LOCK_KEY}::bigint)`.catch(
          () => undefined,
        );
        await held.end({ timeout: 5 }).catch(() => undefined);
      },
    };
  } catch {
    if (client !== null) await client.end({ timeout: 5 }).catch(() => undefined);
    return { kind: 'unavailable', release: noopRelease };
  }
};

/**
 * Abort-aware sleep: resolves after `delayMs` or immediately when the signal
 * aborts, so graceful shutdown never waits out a long interval.
 */
export const extensionsWorkerSleep = (delayMs: number, signal: AbortSignal): Promise<void> => {
  if (signal.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

export interface ExtensionsWorkerLaneDependencies {
  readonly runPass: () => Promise<ExtensionsMaintenanceDrainResult>;
  readonly acquire: () => Promise<ExtensionsWorkerGuardState>;
  readonly release: () => Promise<void>;
  readonly intervalMs: number;
  readonly jitterMs: number;
  readonly maxPasses: number;
  readonly signal: AbortSignal;
  readonly random: () => number;
  readonly sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

export interface ExtensionsWorkerLaneResult {
  readonly ok: true;
  readonly verb: 'worker';
  readonly passes: number;
  readonly examined: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly ambiguous: number;
  readonly refused: number;
  readonly remaining: number;
  readonly watchdog: ExtensionsDrainWatchdogSummary;
  readonly stopped: 'signal' | 'max_passes';
}

const boundedJitterDelay = (intervalMs: number, jitterMs: number, sample: number): number => {
  const normalized = Number.isFinite(sample) && sample >= 0 && sample < 1 ? sample : 0;
  return intervalMs + Math.floor(normalized * (jitterMs + 1));
};

/**
 * Bounded worker loop. Each iteration runs exactly one durable drain pass
 * (bounded by its own limit and the watchdog batch) and then sleeps for the
 * configured interval plus jitter; an idle pass never spins. The signal is
 * only observed between passes, so an in-flight pass settles its operation
 * before shutdown. `release` always runs when the guard was acquired.
 */
export const runExtensionsWorkerLane = async (
  deps: ExtensionsWorkerLaneDependencies,
): Promise<ExtensionsWorkerLaneResult> => {
  const acquired = await deps.acquire();
  if (acquired !== 'acquired') {
    throw new ExtensionsWorkerError(
      acquired === 'busy' ? 'WORKER_ALREADY_RUNNING' : 'DATABASE_UNAVAILABLE',
    );
  }
  let passes = 0;
  let examined = 0;
  let succeeded = 0;
  let failed = 0;
  let ambiguous = 0;
  let refused = 0;
  let remaining = 0;
  let watchdogExamined = 0;
  let watchdogFailed = 0;
  let watchdogAmbiguous = 0;
  let stopped: 'signal' | 'max_passes' = 'signal';
  try {
    for (;;) {
      if (deps.signal.aborted) {
        stopped = 'signal';
        break;
      }
      if (deps.maxPasses > 0 && passes >= deps.maxPasses) {
        stopped = 'max_passes';
        break;
      }
      const summary = await deps.runPass();
      passes += 1;
      examined += summary.examined;
      succeeded += summary.succeeded;
      failed += summary.failed;
      ambiguous += summary.ambiguous;
      refused += summary.refused;
      remaining = summary.remaining;
      watchdogExamined += summary.watchdog.examined;
      watchdogFailed += summary.watchdog.failed;
      watchdogAmbiguous += summary.watchdog.ambiguous;
      if (deps.maxPasses > 0 && passes >= deps.maxPasses) {
        stopped = 'max_passes';
        break;
      }
      if (deps.signal.aborted) {
        stopped = 'signal';
        break;
      }
      const delay = boundedJitterDelay(deps.intervalMs, deps.jitterMs, deps.random());
      await deps.sleep(delay, deps.signal);
    }
  } finally {
    await deps.release();
  }
  return {
    ok: true,
    verb: 'worker',
    passes,
    examined,
    succeeded,
    failed,
    ambiguous,
    refused,
    remaining,
    watchdog: {
      examined: watchdogExamined,
      failed: watchdogFailed,
      ambiguous: watchdogAmbiguous,
    },
    stopped,
  };
};

export interface ExtensionsWorkerSignalHandlers {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

export const installExtensionsWorkerSignals = (): ExtensionsWorkerSignalHandlers => {
  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    },
  };
};

export interface ExtensionsWorkerRunInput {
  readonly env: ExtensionsMaintenanceEnv;
  readonly options: ExtensionsWorkerOptions;
  readonly signal: AbortSignal;
}

const defaultRunWorker = async (
  input: ExtensionsWorkerRunInput,
): Promise<ExtensionsWorkerLaneResult> => {
  process.env.DATABASE_URL = input.env.databaseUrl;
  const app = await NestFactory.createApplicationContext(
    buildExtensionsMaintenanceModule(input.env.boot),
    { logger: false },
  );
  try {
    const db = app.get<DrizzleDB>(DRIZZLE);
    await assertExtensionsMaintenanceDatabaseRole(db);
    const worker = app.get(ExtensionsWorkerService);
    const effect = app.get(ExtensionsEffectService);
    let guard: ExtensionsWorkerGuard | null = null;
    return await runExtensionsWorkerLane({
      runPass: () =>
        runExtensionsDurableDrain(
          buildExtensionsDrainDependencies({
            db,
            worker,
            effect,
            limit: input.options.limit,
          }),
        ),
      acquire: async () => {
        guard = await acquireExtensionsWorkerGuard(input.env.databaseUrl);
        return guard.kind;
      },
      release: async () => {
        const active = guard;
        guard = null;
        if (active !== null) await active.release();
      },
      intervalMs: input.options.intervalMs,
      jitterMs: input.options.jitterMs,
      maxPasses: input.options.maxPasses,
      signal: input.signal,
      random: Math.random,
      sleep: extensionsWorkerSleep,
    });
  } finally {
    await app.close().catch(() => undefined);
  }
};

export interface ExtensionsWorkerCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface ExtensionsWorkerCliDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly resolveBoot?: (source: ExtensionsMaintenanceEnvSource) => ExtensionsBootSnapshot;
  readonly signal?: AbortSignal;
  readonly runWorker?: (input: ExtensionsWorkerRunInput) => Promise<ExtensionsWorkerLaneResult>;
}

const envSourceOf = (
  raw: Readonly<Record<string, string | undefined>>,
): ExtensionsMaintenanceEnvSource => ({
  get: (key: string): string | undefined => raw[key],
});

/**
 * Worker CLI entrypoint. Exit codes match the maintenance command: 0 ok,
 * 2 usage, 3 policy/precondition (including WORKER_ALREADY_RUNNING),
 * 4 flag/write-path gate, 5 environment/database unavailable. Output is one
 * JSON line with bounded counters/codes only: never a path, digest, byte
 * count, URL or credential.
 */
export const runExtensionsWorkerCli = async (
  argv: readonly string[],
  io: ExtensionsWorkerCliIo,
  deps: ExtensionsWorkerCliDependencies = {},
): Promise<number> => {
  const parsed = parseExtensionsWorkerArgs(argv);
  if (parsed.kind === 'help') {
    io.out(extensionsWorkerUsage());
    return 0;
  }
  if (parsed.kind === 'usage') {
    io.err(JSON.stringify({ ok: false, refusal: 'USAGE', reason: parsed.reason }));
    return 2;
  }
  const rawEnv = deps.env ?? process.env;
  const source = envSourceOf(rawEnv);
  const resolveBoot = deps.resolveBoot ?? resolveExtensionsMaintenanceBoot;
  try {
    if (!resolveBoot(source).writesEnabled) {
      io.err(JSON.stringify({ ok: false, verb: 'worker', refusal: 'WRITES_DISABLED' }));
      return 4;
    }
    const env = resolveExtensionsMaintenanceEnv(source);
    const handlers =
      deps.signal !== undefined
        ? { signal: deps.signal, dispose: () => undefined }
        : installExtensionsWorkerSignals();
    try {
      const runWorker = deps.runWorker ?? defaultRunWorker;
      const result = await runWorker({ env, options: parsed.options, signal: handlers.signal });
      io.out(JSON.stringify(result));
      return 0;
    } finally {
      handlers.dispose();
    }
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) {
      io.err(JSON.stringify({ ok: false, verb: 'worker', refusal: error.refusal }));
      return error.exitCode;
    }
    if (error instanceof ExtensionsWorkerError) {
      io.err(JSON.stringify({ ok: false, verb: 'worker', refusal: error.refusal }));
      return error.exitCode;
    }
    io.err(JSON.stringify({ ok: false, verb: 'worker', refusal: 'UNKNOWN' }));
    return 5;
  }
};
