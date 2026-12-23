/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-chained-type-assertions */
/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
/**
 * Test-only trusted receipt factory (outside the production import graph and
 * build: `test/` is excluded from `tsconfig.build.json`). Receipts are never
 * constructed or minted directly here: each call drives the real
 * `DockerService` console transport with a scripted Dockerode double, so the
 * receipt is produced by the same module-private registry used in production.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ConfigService } from '@nestjs/config';
import { ConsoleStartGateError } from 'src/console/console.errors';
import type { TransportResult } from 'src/console/console.types';
import { DockerService } from 'src/docker/docker.service';
import { parseDockerStartedAtUtcNanos } from 'src/docker/runtime-target-identity';
import {
  type ExecutionReceipt,
  type ExecutionReceiptPhase,
  type ExecutionTicket,
  verifyExecutionReceipt,
} from 'src/servers/execution-receipt';
import {
  makeRuntimeContainerInspect,
  RUNTIME_TEST_IMAGE_ID,
  RUNTIME_TEST_STARTED_AT,
} from './runtime-inspect-fixture';

const DEFAULT_RUN_IDENTITY = RUNTIME_TEST_STARTED_AT;
const DEFAULT_EXEC_ID = 'exec-1';
export const TRUSTED_TEST_RUN_IDENTITY = '2026-01-01T00:00:00.000000000Z';

export interface TrustedReceiptSpec {
  readonly phase: ExecutionReceiptPhase;
  readonly exitCode?: number | null;
  readonly runIdentity?: string | null;
  readonly execId?: string | null;
}

const frame = (payload: string): Buffer => {
  const body = Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

/**
 * Minimal readable double whose data/end emission is scheduled on the native
 * promise microtask queue (not timer APIs), so it also works under Jest fake
 * timers used by admission unit tests.
 */
class ScriptedConsoleStream extends EventEmitter {
  private scheduled = false;

  constructor(private readonly payload: Buffer) {
    super();
  }

  override on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === 'data' && !this.scheduled) {
      this.scheduled = true;
      void Promise.resolve().then(() => {
        this.emit('data', this.payload);
        this.emit('end');
      });
    }
    return this;
  }

  destroy(): void {}
}

const containerIdFor = (ticket: ExecutionTicket): string =>
  crypto.createHash('sha256').update(`trusted-receipt:${ticket.serverId}`).digest('hex');

const makeService = (container: {
  inspect: () => Promise<unknown>;
  exec: () => Promise<unknown>;
}) =>
  new DockerService(
    // SAFETY: DockerService only calls getContainer().inspect/exec and
    // getImage().inspect on the scripted console transport path driven here.
    {
      getContainer: () => container,
      getImage: () => ({ inspect: async () => ({ Id: RUNTIME_TEST_IMAGE_ID }) }),
    } as unknown as ConstructorParameters<typeof DockerService>[0],
    new ConfigService({}),
  );

const runTransport = (
  ticket: ExecutionTicket,
  container: { inspect: () => Promise<unknown>; exec: () => Promise<unknown> },
  assertStartAllowed: () => void,
): Promise<TransportResult> => {
  const service = makeService(container);
  return service.executeConsole(
    { serverId: ticket.serverId, localContainerId: containerIdFor(ticket) },
    { verb: 'list' },
    {
      signal: new AbortController().signal,
      stdoutLimitBytes: 16 * 1024,
      beforeStart: async () => undefined,
      assertStartAllowed,
      ticket,
    },
  );
};

const matchingInspect = (ticket: ExecutionTicket, startedAt: string) => async () =>
  makeRuntimeContainerInspect({
    serverId: ticket.serverId,
    containerId: containerIdFor(ticket),
    startedAt,
  });

/**
 * Produces a genuine transport receipt for the exact ticket object. The
 * registry owns the inspection sequence, so calling this twice with the same
 * ticket yields sequences 1 then 2 (never a caller-supplied number).
 */
export const trustedExecutionReceipt = async (
  ticket: ExecutionTicket,
  spec: TrustedReceiptSpec,
): Promise<ExecutionReceipt> => {
  const rawRun = spec.runIdentity === undefined ? DEFAULT_RUN_IDENTITY : spec.runIdentity;
  const runIdentity = rawRun === null ? null : (parseDockerStartedAtUtcNanos(rawRun) ?? null);
  if (rawRun !== null && runIdentity === null) {
    throw new Error('trusted factory requires a UTC nanosecond StartedAt run identity');
  }
  const execId = spec.execId === undefined ? DEFAULT_EXEC_ID : spec.execId;

  let result: TransportResult;
  if (spec.phase === 'NEVER_INVOKED') {
    if (runIdentity === null) {
      if (execId !== null) {
        throw new Error('trusted factory cannot bind exec id without an inspected run');
      }
      result = await runTransport(
        ticket,
        {
          inspect: async () => {
            throw new Error('scripted inspect failure');
          },
          exec: async () => {
            throw new Error('exec must not be created');
          },
        },
        () => undefined,
      );
    } else if (execId === null) {
      result = await runTransport(
        ticket,
        {
          inspect: matchingInspect(ticket, runIdentity),
          exec: async () => {
            throw new Error('scripted exec create failure');
          },
        },
        () => undefined,
      );
    } else {
      result = await runTransport(
        ticket,
        {
          inspect: matchingInspect(ticket, runIdentity),
          exec: async () => ({
            id: execId,
            start: async () => {
              throw new Error('start must not be invoked');
            },
            inspect: async () => ({ Running: false, ExitCode: 0 }),
          }),
        },
        () => {
          throw new ConsoleStartGateError('unavailable');
        },
      );
    }
  } else {
    if (runIdentity === null || execId === null) {
      throw new Error('started receipt requires run and exec bindings');
    }
    if (spec.phase === 'EXIT_CONFIRMED') {
      const exitCode = spec.exitCode === undefined ? 0 : spec.exitCode;
      if (exitCode === null || !Number.isSafeInteger(exitCode)) {
        throw new Error('EXIT_CONFIRMED requires an integer exit code');
      }
      result = await runTransport(
        ticket,
        {
          inspect: matchingInspect(ticket, runIdentity),
          exec: async () => ({
            id: execId,
            start: async () => new ScriptedConsoleStream(frame('There are 0 players online.\n')),
            inspect: async () => ({ Running: false, ExitCode: exitCode }),
          }),
        },
        () => undefined,
      );
    } else {
      result = await runTransport(
        ticket,
        {
          inspect: matchingInspect(ticket, runIdentity),
          exec: async () => ({
            id: execId,
            start: async () => {
              throw new Error('scripted start failure');
            },
            inspect: async () => ({ Running: false, ExitCode: 0 }),
          }),
        },
        () => undefined,
      );
    }
  }

  const view = verifyExecutionReceipt(result.receipt);
  if (view === null) throw new Error('trusted transport produced an unverifiable receipt');
  if (
    view.ticket !== ticket ||
    view.phase !== spec.phase ||
    view.runIdentity !== runIdentity ||
    view.execId !== execId
  ) {
    throw new Error('trusted transport receipt does not match the requested binding');
  }
  return result.receipt;
};

/** Convenience alias for the common unknown-outcome proof. */
export const trustedUnknownReceipt = (
  ticket: ExecutionTicket,
  overrides: Partial<Omit<TrustedReceiptSpec, 'phase'>> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, { phase: 'OUTCOME_UNKNOWN', ...overrides });

export const trustedExitReceipt = (
  ticket: ExecutionTicket,
  overrides: Partial<Omit<TrustedReceiptSpec, 'phase'>> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, { phase: 'EXIT_CONFIRMED', exitCode: 0, ...overrides });

export const trustedNeverInvokedReceipt = (
  ticket: ExecutionTicket,
  overrides: Partial<Omit<TrustedReceiptSpec, 'phase'>> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, {
    phase: 'NEVER_INVOKED',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: null,
    ...overrides,
  });
