/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-runtime-typeof */
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, SYSTEM_EVENT_TYPES } from 'src/audit/audit-actions';
import { DRIZZLE } from 'src/db/db.module';
import { modPermissions, users } from 'src/db/schema';
import type { ExecutionReceipt, ExecutionTicket } from 'src/servers/execution-receipt';
import { PROCESS_OWNERSHIP } from 'src/servers/process-ownership';
import {
  RCON_ADMISSION_OPTIONS,
  RCON_BOOT_BARRIER_MS,
  RconAdmissionService,
  type RconReservation,
} from 'src/servers/rcon-admission.service';
import { ServersService } from 'src/servers/servers.service';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from '../../test/support/trusted-receipt-factory';
import {
  ConsoleAuditUnavailableError,
  ConsoleBusyError,
  ConsoleDockerUnavailableError,
  ConsoleForbiddenError,
  ConsoleNotFoundError,
  ConsoleRateLimitError,
  ConsoleRconUnavailableError,
  ConsoleSessionExpiredError,
  ConsoleStateUnavailableError,
  ConsoleTargetUnavailableError,
  ConsoleTimeoutError,
} from './console.errors';
import {
  CONSOLE_TRANSPORT,
  type ConsoleFailureReason,
  type ConsoleTransport,
  type ConsoleTransportOptions,
  type TransportFailure,
  type TransportResult,
} from './console.types';
import { ConsoleBrokerService } from './console-broker.service';

type FreshRow = { role: string; status: string; mustChangePassword: boolean };
type PermissionRow = { id: string; permission: string; serverId: string | null };
type SelectableTable = typeof users | typeof modPermissions;
type SnapshotRow = {
  userId: string;
  role: string;
  status: string;
  mustChangePassword: boolean;
  serverId: string | null;
  serverStatus: string | null;
  containerId: string | null;
  visible: boolean;
  hasPermission: boolean;
  provider: string | null;
  version: string | null;
  port: number | null;
  maxPlayers: number | null;
  difficulty: string | null;
  gamemode: string | null;
  pvp: boolean | null;
  memoryLimitMb: number | null;
  motd: string | null;
  levelSeed: string | null;
  onlineMode: boolean | null;
  viewDistance: number | null;
  allowFlight: boolean | null;
  worldPath: string | null;
};

const serverId = '11111111-1111-4111-8111-111111111111';
const adminId = '22222222-2222-4222-8222-222222222222';
const modId = '33333333-3333-4333-8333-333333333333';
const serverContainerId = `${'a'.repeat(64)}`;
const otherContainerId = `${'b'.repeat(64)}`;
const serverRow = {
  id: serverId,
  name: 'console-target',
  status: 'RUNNING' as const,
  containerId: serverContainerId,
  provider: 'PAPER' as const,
  version: '1.21.1',
  port: 25565,
  maxPlayers: 20,
  difficulty: 'NORMAL' as const,
  gamemode: 'SURVIVAL' as const,
  pvp: true,
  memoryLimitMb: 2048,
  motd: null,
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: '/data/world',
  rconPassword: null,
  ownerId: '44444444-4444-4444-8444-444444444444',
  accessType: 'OPEN' as const,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

const asAdmin = () => ({
  kind: 'USER' as const,
  userId: adminId,
  accessExpiresAtEpochMs: Date.now() + 900_000,
});

const asMod = () => ({
  kind: 'USER' as const,
  userId: modId,
  accessExpiresAtEpochMs: Date.now() + 900_000,
});

const receiptFor = (
  ticket: ExecutionTicket,
  overrides: Partial<TrustedReceiptSpec> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(ticket, {
    phase: 'OUTCOME_UNKNOWN',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-1',
    exitCode: null,
    ...overrides,
  });

const successResponse = async (
  ticket: ExecutionTicket,
  output = 'ok\n',
): Promise<TransportResult> => ({
  ok: true,
  value: { output, truncated: false },
  receipt: await receiptFor(ticket, { phase: 'EXIT_CONFIRMED', exitCode: 0 }),
});

const failureResponse = (
  ticket: ExecutionTicket,
  failure: TransportFailure,
): Promise<TransportResult> => {
  if (failure.phase === 'not_started') {
    return receiptFor(ticket, {
      phase: 'NEVER_INVOKED',
      execId: null,
    }).then((receipt) => ({ ok: false as const, failure, receipt }));
  }
  if (failure.phase === 'finished') {
    return receiptFor(ticket, {
      phase: 'EXIT_CONFIRMED',
      exitCode: 0,
    }).then((receipt) => ({ ok: false as const, failure, receipt }));
  }
  return receiptFor(ticket, { phase: 'OUTCOME_UNKNOWN' }).then((receipt) => ({
    ok: false as const,
    failure,
    receipt,
  }));
};

const transportFailureCases: ReadonlyArray<readonly [ConsoleFailureReason, new () => Error]> = [
  ['daemon_unavailable', ConsoleDockerUnavailableError],
  ['rcon_failed', ConsoleRconUnavailableError],
  ['invalid_stream', ConsoleRconUnavailableError],
  ['timeout', ConsoleTimeoutError],
];

const dialect = new PgDialect();
const statementText = (statement: SQL | string): string => {
  if (typeof statement === 'string') return statement;
  return dialect.sqlToQuery(statement).sql;
};

describe('ConsoleBrokerService', () => {
  let broker: ConsoleBrokerService;
  let configGet: jest.Mock;
  let findVisible: jest.Mock;
  let transportExecute: jest.Mock;
  let auditRecord: jest.Mock;
  let eventsEmit: jest.Mock;
  let freshRows: FreshRow[];
  let freshError: Error | undefined;
  let permissionRows: PermissionRow[];
  let permissionError: Error | undefined;
  let snapshotRow: SnapshotRow | undefined;
  let snapshotError: Error | undefined;
  let dbSelect: jest.Mock;
  let dbExecute: jest.Mock;
  let dbLimit: jest.Mock;
  let permissionLimit: jest.Mock;
  let txExecute: jest.Mock;
  let txSelect: jest.Mock;
  let txObject = { tag: 'terminal-tx', execute: jest.fn(), select: jest.fn() };
  let dbTransaction: jest.Mock;
  let monotonicNow: number;
  let admission: RconAdmissionService;

  const allowedSnapshot = (overrides: Partial<SnapshotRow> = {}): SnapshotRow => ({
    userId: adminId,
    role: 'ADMIN',
    status: 'ACTIVE',
    mustChangePassword: false,
    serverId,
    serverStatus: 'RUNNING',
    containerId: serverContainerId,
    visible: true,
    hasPermission: true,
    provider: serverRow.provider,
    version: serverRow.version,
    port: serverRow.port,
    maxPlayers: serverRow.maxPlayers,
    difficulty: serverRow.difficulty,
    gamemode: serverRow.gamemode,
    pvp: serverRow.pvp,
    memoryLimitMb: serverRow.memoryLimitMb,
    motd: serverRow.motd,
    levelSeed: serverRow.levelSeed,
    onlineMode: serverRow.onlineMode,
    viewDistance: serverRow.viewDistance,
    allowFlight: serverRow.allowFlight,
    worldPath: serverRow.worldPath,
    ...overrides,
  });

  const setupTransport = (
    implementation?: (
      target: Parameters<ConsoleTransport['execute']>[0],
      command: Parameters<ConsoleTransport['execute']>[1],
      options: ConsoleTransportOptions,
    ) => Promise<TransportResult>,
  ): void => {
    transportExecute.mockImplementation(
      implementation ??
        (async (_target, _command, options) => {
          await options.beforeStart();
          options.assertStartAllowed?.();
          return successResponse(options.ticket);
        }),
    );
  };

  beforeEach(async () => {
    jest.useRealTimers();
    monotonicNow = RCON_BOOT_BARRIER_MS;
    configGet = jest.fn((key: string) => (key === 'SERVER_CONSOLE_ENABLED' ? 'true' : undefined));
    findVisible = jest.fn().mockResolvedValue(serverRow);
    transportExecute = jest.fn();
    auditRecord = jest.fn().mockResolvedValue({});
    eventsEmit = jest.fn().mockResolvedValue({});
    freshRows = [{ role: 'ADMIN', status: 'ACTIVE', mustChangePassword: false }];
    freshError = undefined;
    permissionRows = [];
    permissionError = undefined;
    snapshotRow = allowedSnapshot();
    snapshotError = undefined;
    dbLimit = jest.fn(async () => {
      if (freshError) throw freshError;
      return freshRows;
    });
    permissionLimit = jest.fn(async () => {
      if (permissionError) throw permissionError;
      return permissionRows;
    });
    const freshChain = {
      from: jest.fn(),
      where: jest.fn(),
      limit: dbLimit,
    };
    freshChain.from.mockReturnValue(freshChain);
    freshChain.where.mockReturnValue(freshChain);
    const permissionChain = {
      from: jest.fn(),
      where: jest.fn(),
      limit: permissionLimit,
    };
    permissionChain.from.mockReturnValue(permissionChain);
    permissionChain.where.mockReturnValue(permissionChain);
    dbSelect = jest.fn(() => ({
      from: jest.fn((table: SelectableTable) =>
        table === modPermissions ? permissionChain : freshChain,
      ),
    }));
    dbExecute = jest.fn(async () => {
      if (snapshotError) throw snapshotError;
      return snapshotRow === undefined ? [] : [snapshotRow];
    });
    txExecute = jest.fn(async (statement: SQL | string) => {
      const text = statementText(statement);
      if (text.includes('must_change_password')) {
        if (snapshotError) throw snapshotError;
        return snapshotRow === undefined ? [] : [snapshotRow];
      }
      return [];
    });
    txSelect = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          for: jest.fn(async () => [serverRow]),
        })),
      })),
    }));
    txObject = { tag: 'terminal-tx', execute: txExecute, select: txSelect };
    dbTransaction = jest.fn(
      async (callback: (tx: typeof txObject) => Promise<number | undefined>) => callback(txObject),
    );
    const db = {
      select: dbSelect,
      execute: dbExecute,
      transaction: dbTransaction,
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConsoleBrokerService,
        RconAdmissionService,
        {
          provide: PROCESS_OWNERSHIP,
          useValue: { canAdmit: () => true, ownerEpoch: 1 },
        },
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: { now: () => monotonicNow, bootStartedAt: 0 },
        },
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: ServersService, useValue: { findVisibleServerForConsole: findVisible } },
        { provide: CONSOLE_TRANSPORT, useValue: { execute: transportExecute } },
        { provide: AuditService, useValue: { record: auditRecord } },
        { provide: SystemEventsService, useValue: { emit: eventsEmit } },
        { provide: DRIZZLE, useValue: db },
      ],
    }).compile();

    broker = module.get<ConsoleBrokerService>(ConsoleBrokerService);
    admission = module.get<RconAdmissionService>(RconAdmissionService);
    setupTransport();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('commits dispatch before start, then terminal audit and completed event in one transaction with integer duration', async () => {
    const sentinelCommand = 'SENTINEL_SAY_TEXT_DO_NOT_PERSIST';
    transportExecute.mockImplementation(async (_target, _command, options) => {
      await options.beforeStart();
      options.assertStartAllowed?.();
      // SAFETY: Mock call inputs are produced by the broker fixture and match the audit shape asserted below.
      const lastAuditInput = auditRecord.mock.calls.at(-1)?.[0] as { action?: string } | undefined;
      expect(lastAuditInput?.action).toBe(AUDIT_ACTIONS.serverConsoleDispatch);
      return successResponse(options.ticket, 'Hello\n');
    });

    const result = await broker.execute(asAdmin(), serverId, {
      command: `say ${sentinelCommand}`,
    });

    expect(result.commandId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(result.output).toBe('Hello\n');
    expect(result.truncated).toBe(false);
    expect(findVisible).toHaveBeenCalledTimes(1);
    expect(findVisible).toHaveBeenCalledWith(serverId, { id: adminId, role: 'ADMIN' });
    expect(permissionLimit).not.toHaveBeenCalled();
    expect(txExecute).toHaveBeenCalled();
    expect(dbExecute).toHaveBeenCalledTimes(1);
    expect(transportExecute).toHaveBeenCalledTimes(1);
    const transportCall = transportExecute.mock.calls[0];
    expect(transportCall?.[0]).toEqual({
      serverId,
      localContainerId: serverContainerId,
    });
    expect(transportCall?.[1]).toEqual({ verb: 'say', text: sentinelCommand });
    expect(transportCall?.[2]?.stdoutLimitBytes).toBe(16 * 1024);
    expect(transportCall?.[2]?.signal).toBeInstanceOf(AbortSignal);
    expect(transportCall?.[2]?.beforeStart).toBeInstanceOf(Function);
    expect(transportCall?.[2]?.assertStartAllowed).toBeInstanceOf(Function);

    expect(auditRecord).toHaveBeenCalledTimes(2);
    // SAFETY: The mock captures the exact audit input object constructed by the broker under test.
    const dispatchInput = auditRecord.mock.calls[0]?.[0] as {
      actor: unknown;
      action: string;
      targetType: string;
      targetId: string;
      outcome: string;
      metadata: {
        commandId: string;
        verb: string;
        transport: string;
      };
    };
    expect(auditRecord.mock.calls[0]?.[1]).toBe(txObject);
    expect(dispatchInput).toEqual({
      actor: { type: 'USER', id: adminId },
      action: AUDIT_ACTIONS.serverConsoleDispatch,
      targetType: 'server',
      targetId: serverId,
      outcome: 'SUCCESS',
      metadata: {
        commandId: result.commandId,
        verb: 'say',
        transport: 'docker_exec',
      },
    });

    // SAFETY: The mock captures the exact terminal audit input object constructed by the broker under test.
    const executeInput = auditRecord.mock.calls[1]?.[0] as {
      action: string;
      outcome: string;
      metadata: {
        commandId: string;
        verb: string;
        transport: string;
        durationMs: unknown;
        truncated: boolean;
      };
    };
    const terminalTx = auditRecord.mock.calls[1]?.[1];
    expect(executeInput.action).toBe(AUDIT_ACTIONS.serverConsoleExecute);
    expect(executeInput.outcome).toBe('SUCCESS');
    expect(executeInput.metadata.commandId).toBe(result.commandId);
    expect(executeInput.metadata.verb).toBe('say');
    expect(executeInput.metadata.transport).toBe('docker_exec');
    expect(Number.isInteger(executeInput.metadata.durationMs)).toBe(true);
    expect(executeInput.metadata.durationMs).toEqual(expect.any(Number));
    expect(executeInput.metadata.truncated).toBe(false);
    expect(terminalTx).toBe(txObject);
    expect(eventsEmit).toHaveBeenCalledTimes(1);
    // SAFETY: The mock captures the exact completed-event input constructed by the broker under test.
    const eventInput = eventsEmit.mock.calls[0]?.[0] as {
      type: string;
      actor: unknown;
      targetType: string;
      targetId: string;
      payload: unknown;
    };
    expect(eventsEmit.mock.calls[0]?.[1]).toBe(terminalTx);
    expect(eventInput).toEqual({
      type: SYSTEM_EVENT_TYPES.serverConsoleCompleted,
      actor: { type: 'USER', id: adminId },
      targetType: 'server',
      targetId: serverId,
      payload: {
        commandId: result.commandId,
        verb: 'say',
        transport: 'docker_exec',
        from: 'DISPATCH_AUTHORIZED',
        to: 'COMPLETED',
        truncated: false,
      },
    });

    const persistedAuditAndEvents = JSON.stringify([
      auditRecord.mock.calls.map((call) => call[0]),
      eventsEmit.mock.calls.map((call) => call[0]),
    ]);
    expect(persistedAuditAndEvents).not.toContain(sentinelCommand);

    setupTransport();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject({
      output: 'ok\n',
    });
    expect(transportExecute).toHaveBeenCalledTimes(2);
  });

  it('returns NOT_FOUND when the feature flag is off for valid and malformed commands alike, never touching DB, visibility or transport', async () => {
    configGet.mockImplementation((key: string) =>
      key === 'SERVER_CONSOLE_ENABLED' ? 'false' : undefined,
    );
    for (const command of ['list', 'LIST', 'say ', 'bad\ncommand']) {
      await expect(broker.execute(asAdmin(), serverId, { command })).rejects.toBeInstanceOf(
        ConsoleNotFoundError,
      );
    }
    expect(dbSelect).not.toHaveBeenCalled();
    expect(findVisible).not.toHaveBeenCalled();
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND for a MOD while the feature flag is off, before DB, visibility, permission or transport', async () => {
    configGet.mockImplementation((key: string) =>
      key === 'SERVER_CONSOLE_ENABLED' ? 'false' : undefined,
    );
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [{ id: 'perm-1', permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }];
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleNotFoundError,
    );
    expect(dbSelect).not.toHaveBeenCalled();
    expect(findVisible).not.toHaveBeenCalled();
    expect(permissionLimit).not.toHaveBeenCalled();
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('rejects a fresh principal that is not ACTIVE ADMIN or MOD without forced recovery', async () => {
    for (const row of [
      { role: 'ADMIN', status: 'BANNED', mustChangePassword: false },
      { role: 'MOD', status: 'BANNED', mustChangePassword: false },
      { role: 'USER', status: 'ACTIVE', mustChangePassword: false },
      { role: 'ADMIN', status: 'ACTIVE', mustChangePassword: true },
    ]) {
      freshRows = [row];
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
        ConsoleForbiddenError,
      );
    }
    freshRows = [];
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleForbiddenError,
    );
    expect(findVisible).not.toHaveBeenCalled();
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('allows a MOD with SERVER_CONSOLE_EXECUTE on a visible target and rechecks role, visibility and grant before start', async () => {
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [{ id: 'perm-1', permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }];
    snapshotRow = allowedSnapshot({ userId: modId, role: 'MOD', hasPermission: true });
    const result = await broker.execute(asMod(), serverId, { command: 'list' });
    expect(result).toMatchObject({ output: 'ok\n', truncated: false });
    expect(findVisible).toHaveBeenCalledTimes(1);
    expect(findVisible).toHaveBeenCalledWith(serverId, { id: modId, role: 'MOD' });
    expect(permissionLimit).toHaveBeenCalledTimes(1);
    expect(txExecute).toHaveBeenCalled();
    expect(transportExecute).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledTimes(2);
  });

  it('returns the same NOT_FOUND for a MOD with a grant but no visibility, before any permission lookup', async () => {
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [{ id: 'perm-1', permission: 'SERVER_CONSOLE_EXECUTE', serverId }];
    findVisible.mockResolvedValueOnce(null);
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleNotFoundError,
    );
    expect(permissionLimit).not.toHaveBeenCalled();
    expect(transportExecute).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('returns ConsoleForbidden for a MOD on a visible target without SERVER_CONSOLE_EXECUTE', async () => {
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [];
    findVisible.mockResolvedValueOnce(serverRow);
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleForbiddenError,
    );
    expect(permissionLimit).toHaveBeenCalledTimes(1);
    expect(transportExecute).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('fails closed with ConsoleStateUnavailable when the MOD permission lookup fails', async () => {
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionError = new Error('permission db down');
    findVisible.mockResolvedValueOnce(serverRow);
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleStateUnavailableError,
    );
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('aborts before start when a MOD grant is revoked between preflight and beforeStart', async () => {
    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [{ id: 'perm-1', permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }];
    snapshotRow = allowedSnapshot({ userId: modId, role: 'MOD', hasPermission: true });
    setupTransport(async (_target, _command, options) => {
      snapshotRow = allowedSnapshot({ userId: modId, role: 'MOD', hasPermission: false });
      await options.beforeStart();
      return successResponse(options.ticket);
    });
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleForbiddenError,
    );
    expect(permissionLimit).toHaveBeenCalledTimes(1);
    expect(transportExecute).toHaveBeenCalledTimes(1);
    expect(auditRecord).not.toHaveBeenCalled();
    expect(eventsEmit).not.toHaveBeenCalled();
  });

  it('fails closed with ConsoleStateUnavailable when fresh user or visibility DB reads fail', async () => {
    freshError = new Error('db down');
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleStateUnavailableError,
    );
    expect(findVisible).not.toHaveBeenCalled();

    freshError = undefined;
    findVisible.mockRejectedValueOnce(new Error('db down'));
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleStateUnavailableError,
    );
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('maps absent/CREATING visibility to NOT_FOUND and non-RUNNING state to ConsoleTargetUnavailable', async () => {
    findVisible.mockResolvedValueOnce(null);
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleNotFoundError,
    );

    for (const row of [
      { ...serverRow, status: 'STOPPED' },
      { ...serverRow, status: 'STOPPING' },
      { ...serverRow, status: 'STARTING' },
      { ...serverRow, containerId: null },
    ]) {
      findVisible.mockResolvedValueOnce(row);
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
        ConsoleTargetUnavailableError,
      );
    }
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('rejects a changed target or principal in beforeStart and maps admission errors without terminal audit', async () => {
    snapshotRow = allowedSnapshot({ containerId: otherContainerId });
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleTargetUnavailableError,
    );
    expect(auditRecord).not.toHaveBeenCalled();
    expect(eventsEmit).not.toHaveBeenCalled();

    snapshotRow = allowedSnapshot();
    snapshotError = new Error('db unavailable');
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleStateUnavailableError,
    );
    expect(auditRecord).not.toHaveBeenCalled();

    snapshotError = undefined;
    auditRecord.mockRejectedValueOnce(new Error('audit insert failed'));
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleAuditUnavailableError,
    );
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(eventsEmit).not.toHaveBeenCalled();
  });

  it('does not audit a failure before dispatch and cancels the unused ticket', async () => {
    setupTransport(async (_target, _command, options) =>
      failureResponse(options.ticket, { reason: 'target_changed', phase: 'not_started' }),
    );
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleTargetUnavailableError,
    );
    expect(auditRecord).not.toHaveBeenCalled();
    expect(findVisible).toHaveBeenCalledTimes(1);

    setupTransport();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject({
      output: 'ok\n',
    });
  });

  it.each(
    transportFailureCases,
  )('maps transport failure %s when dispatch was not persisted', async (reason, errorType) => {
    setupTransport(async (_target, _command, options) =>
      failureResponse(options.ticket, { reason, phase: 'not_started' }),
    );
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      errorType,
    );
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['authorization_stale', ConsoleStateUnavailableError],
    ['authorization_unavailable', ConsoleStateUnavailableError],
    ['session_expired', ConsoleSessionExpiredError],
  ] as const)('maps start-gate failure %s to %s', async (reason, errorType) => {
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      return failureResponse(options.ticket, { reason, phase: 'not_started' });
    });
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      errorType,
    );
  });

  it('records FAILURE after dispatch, keeps the slot held on unknown outcome and requires proof after 10 s', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    let capturedTicket: ExecutionTicket | undefined;
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      capturedTicket = options.ticket;
      return failureResponse(options.ticket, { reason: 'invalid_stream', phase: 'unknown' });
    });

    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleRconUnavailableError,
    );

    expect(auditRecord).toHaveBeenCalledTimes(2);
    // SAFETY: The mock captures the exact terminal failure audit input constructed by the broker.
    const failureInput = auditRecord.mock.calls[1]?.[0] as {
      action: string;
      outcome: string;
      metadata: {
        commandId: string;
        verb: string;
        transport: string;
        durationMs: unknown;
        reason: string;
        phase: string;
      };
    };
    expect(failureInput.action).toBe(AUDIT_ACTIONS.serverConsoleExecute);
    expect(failureInput.outcome).toBe('FAILURE');
    expect(failureInput.metadata.reason).toBe('invalid_stream');
    expect(failureInput.metadata.phase).toBe('unknown');
    expect(Number.isInteger(failureInput.metadata.durationMs)).toBe(true);
    expect(failureInput.metadata).not.toHaveProperty('truncated');
    expect(auditRecord.mock.calls[1]).toHaveLength(1);
    expect(eventsEmit).not.toHaveBeenCalled();

    transportExecute.mockClear();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleBusyError,
    );
    expect(transportExecute).not.toHaveBeenCalled();

    jest.advanceTimersByTime(10_000);
    monotonicNow += 10_000;
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleBusyError,
    );
    expect(transportExecute).not.toHaveBeenCalled();

    if (capturedTicket === undefined) throw new Error('missing captured ticket');
    // SAFETY: the broker passes the admission reservation object in options.ticket; the fixture captured that exact object.
    const reservation = capturedTicket as RconReservation;
    admission.finish(
      reservation,
      await receiptFor(capturedTicket, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    jest.useRealTimers();
    setupTransport();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject({
      output: 'ok\n',
    });
    expect(eventsEmit).toHaveBeenCalledTimes(1);
  });

  it('keeps a proof-before-10s console hold until the minimum boundary without success audit or event', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    let capturedTicket: ExecutionTicket | undefined;
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      capturedTicket = options.ticket;
      return failureResponse(options.ticket, { reason: 'timeout', phase: 'unknown' });
    });

    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleTimeoutError,
    );
    expect(auditRecord).toHaveBeenCalledTimes(2);
    expect(eventsEmit).not.toHaveBeenCalled();

    if (capturedTicket === undefined) throw new Error('missing captured ticket');
    // SAFETY: the broker passes the admission reservation object in options.ticket; the fixture captured that exact object.
    const reservation = capturedTicket as RconReservation;
    admission.finish(
      reservation,
      await receiptFor(capturedTicket, {
        phase: 'EXIT_CONFIRMED',
        exitCode: 0,
      }),
    );
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleBusyError,
    );
    expect(eventsEmit).not.toHaveBeenCalled();

    monotonicNow += 10_000;
    jest.advanceTimersByTime(10_000);
    expect(eventsEmit).not.toHaveBeenCalled();

    jest.useRealTimers();
    setupTransport();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject({
      output: 'ok\n',
    });
    expect(eventsEmit).toHaveBeenCalledTimes(1);
  });

  it('keeps the original transport error when failure audit persistence fails', async () => {
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      return failureResponse(options.ticket, { reason: 'rcon_failed', phase: 'finished' });
    });
    auditRecord
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('audit failure write failed'));

    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleRconUnavailableError,
    );
    expect(auditRecord).toHaveBeenCalledTimes(2);
  });

  it('returns ConsoleAuditUnavailable and no output when terminal audit transaction fails', async () => {
    auditRecord
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('terminal insert failed'));
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleAuditUnavailableError,
    );
    expect(eventsEmit).not.toHaveBeenCalled();
    expect(auditRecord).toHaveBeenCalledTimes(2);
    expect(auditRecord.mock.calls[1]?.[0]).toMatchObject({
      action: AUDIT_ACTIONS.serverConsoleExecute,
      outcome: 'SUCCESS',
    });

    auditRecord.mockReset().mockResolvedValue({});
    eventsEmit.mockRejectedValueOnce(new Error('event insert failed'));
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleAuditUnavailableError,
    );

    setupTransport();
    auditRecord.mockResolvedValue({});
    eventsEmit.mockResolvedValue({});
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject({
      output: 'ok\n',
    });
  });

  it('enforces the per-user rate limit before reserving a slot or calling transport', async () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject(
        { output: 'ok\n' },
      );
    }
    transportExecute.mockClear();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleRateLimitError,
    );
    expect(transportExecute).not.toHaveBeenCalled();
    expect(auditRecord).toHaveBeenCalledTimes(12);
  });

  it('fails closed with ConsoleStateUnavailable during boot hold without rate, audit, transaction or transport', async () => {
    monotonicNow = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
        ConsoleStateUnavailableError,
      );
    }
    expect(transportExecute).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
    expect(dbTransaction).not.toHaveBeenCalled();

    monotonicNow = RCON_BOOT_BARRIER_MS;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).resolves.toMatchObject(
        { output: 'ok\n' },
      );
    }
    transportExecute.mockClear();
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleRateLimitError,
    );
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('aborts an in-flight transport when shared admission shuts down and keeps the unproven outcome held', async () => {
    let entered: () => void = () => {};
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let signalSeen: AbortSignal | undefined;
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      signalSeen = options.signal;
      entered();
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) {
          resolve();
          return;
        }
        options.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return failureResponse(options.ticket, { reason: 'timeout', phase: 'unknown' });
    });

    const execution = broker.execute(asAdmin(), serverId, { command: 'list' });
    await enteredPromise;
    expect(signalSeen?.aborted).toBe(false);
    admission.beginShutdown();
    expect(signalSeen?.aborted).toBe(true);
    expect(signalSeen?.reason).toBe('shutdown');
    await expect(execution).rejects.toBeInstanceOf(ConsoleTimeoutError);
    expect(auditRecord).toHaveBeenCalledTimes(2);
    await expect(admission.drainUntil(monotonicNow)).resolves.toBe(false);
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleStateUnavailableError,
    );
    expect(transportExecute).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing or expired access credential before dispatch', async () => {
    await expect(
      broker.execute({ kind: 'USER', userId: adminId }, serverId, { command: 'list' }),
    ).rejects.toBeInstanceOf(ConsoleSessionExpiredError);
    await expect(
      broker.execute(
        {
          kind: 'USER',
          userId: adminId,
          accessExpiresAtEpochMs: Date.now() - 1,
        },
        serverId,
        { command: 'list' },
      ),
    ).rejects.toBeInstanceOf(ConsoleSessionExpiredError);
    expect(findVisible).not.toHaveBeenCalled();
    expect(transportExecute).not.toHaveBeenCalled();
  });

  it('denies hidden and visible-but-forbidden targets at the final start snapshot without audit', async () => {
    snapshotRow = allowedSnapshot({ visible: false });
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleNotFoundError,
    );
    expect(auditRecord).not.toHaveBeenCalled();

    freshRows = [{ role: 'MOD', status: 'ACTIVE', mustChangePassword: false }];
    permissionRows = [{ id: 'perm-1', permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }];
    snapshotRow = allowedSnapshot({ userId: modId, role: 'MOD', hasPermission: false });
    await expect(broker.execute(asMod(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleForbiddenError,
    );
    expect(auditRecord).not.toHaveBeenCalled();
    expect(transportExecute).toHaveBeenCalledTimes(2);
  });

  it('allows one already-confirmed start after revocation but withholds the reply output with fixed audit', async () => {
    const sentinelOutput = 'SENTINEL_WITHHELD_OUTPUT_AND_NAME';
    let startAllowed = false;
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      snapshotRow = allowedSnapshot({ role: 'USER', hasPermission: false });
      options.assertStartAllowed?.();
      startAllowed = true;
      return successResponse(options.ticket, sentinelOutput);
    });
    // The second assertion is still inside the same start window; only one start is allowed.
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleForbiddenError,
    );
    expect(startAllowed).toBe(true);
    expect(auditRecord).toHaveBeenCalledTimes(2);
    const failureAudit = auditRecord.mock.calls[1]?.[0] as {
      outcome: string;
      metadata: { reason: string; phase: string };
    };
    expect(failureAudit.outcome).toBe('FAILURE');
    expect(failureAudit.metadata).toMatchObject({
      reason: 'result_withheld',
      phase: 'finished',
    });
    expect(JSON.stringify(auditRecord.mock.calls)).not.toContain(sentinelOutput);
    expect(eventsEmit).not.toHaveBeenCalled();
  });

  it('withholds output for hidden, expired, uncertain and drifted targets after reply', async () => {
    const output = 'SENTINEL_AFTER_REPLY_OUTPUT';
    const cases: Array<{
      label: string;
      mutate: () => void;
      restore: () => void;
      expected: new () => Error;
    }> = [
      {
        label: 'hidden',
        mutate: () => {
          snapshotRow = allowedSnapshot({ visible: false });
        },
        restore: () => {
          snapshotRow = allowedSnapshot();
        },
        expected: ConsoleNotFoundError,
      },
      {
        label: 'uncertain',
        mutate: () => {
          snapshotError = new Error('db down');
        },
        restore: () => {
          snapshotError = undefined;
        },
        expected: ConsoleStateUnavailableError,
      },
      {
        label: 'drift',
        mutate: () => {
          snapshotRow = allowedSnapshot({ containerId: otherContainerId });
        },
        restore: () => {
          snapshotRow = allowedSnapshot();
        },
        expected: ConsoleTargetUnavailableError,
      },
    ];

    for (const testCase of cases) {
      auditRecord.mockClear();
      eventsEmit.mockClear();
      setupTransport(async (_target, _command, options) => {
        await options.beforeStart();
        options.assertStartAllowed?.();
        testCase.mutate();
        return successResponse(options.ticket, output);
      });
      await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
        testCase.expected,
      );
      expect(auditRecord).toHaveBeenCalledTimes(2);
      const withheld = auditRecord.mock.calls[1]?.[0] as {
        outcome: string;
        metadata: { reason: string; phase: string };
      };
      expect(withheld.outcome).toBe('FAILURE');
      expect(withheld.metadata).toMatchObject({
        reason: 'result_withheld',
        phase: 'finished',
      });
      expect(JSON.stringify(auditRecord.mock.calls)).not.toContain(output);
      expect(eventsEmit).not.toHaveBeenCalled();
      testCase.restore();
    }
  });

  it('withholds output with 401 when the access credential expires after reply', async () => {
    const expiresAt = Date.now() + 1000;
    const principal = { kind: 'USER' as const, userId: adminId, accessExpiresAtEpochMs: expiresAt };
    let nowSpy: jest.SpyInstance | undefined;
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      options.assertStartAllowed?.();
      nowSpy = jest.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      return successResponse(options.ticket, 'SENTINEL_EXPIRED_OUTPUT');
    });
    try {
      await expect(broker.execute(principal, serverId, { command: 'list' })).rejects.toBeInstanceOf(
        ConsoleSessionExpiredError,
      );
    } finally {
      nowSpy?.mockRestore();
    }
    expect(auditRecord).toHaveBeenCalledTimes(2);
    expect(auditRecord.mock.calls[1]?.[0]).toMatchObject({
      outcome: 'FAILURE',
      metadata: { reason: 'result_withheld', phase: 'finished' },
    });
    expect(eventsEmit).not.toHaveBeenCalled();
  });

  it('does not emit a withheld audit when terminal exit is not proven', async () => {
    setupTransport(async (_target, _command, options) => {
      await options.beforeStart();
      snapshotRow = allowedSnapshot({ visible: false });
      return failureResponse(options.ticket, { reason: 'target_changed', phase: 'not_started' });
    });
    await expect(broker.execute(asAdmin(), serverId, { command: 'list' })).rejects.toBeInstanceOf(
      ConsoleNotFoundError,
    );
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord.mock.calls[0]?.[0]).toMatchObject({
      action: AUDIT_ACTIONS.serverConsoleDispatch,
    });
    expect(eventsEmit).not.toHaveBeenCalled();
  });
});
