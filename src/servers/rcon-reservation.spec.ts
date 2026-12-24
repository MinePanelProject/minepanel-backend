/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DrizzleDB } from 'src/db/db.module';
import type { Server } from 'src/db/schema';
import { captureSealedEnrollment } from 'src/player-management/evidence/sealed-enrollment';
import {
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../test/support/player-read-enrollment-fixture';
import {
  type TrustedReceiptSpec,
  trustedExecutionReceipt,
} from '../../test/support/trusted-receipt-factory';
import { type ExecutionReceipt } from './execution-receipt';
import type { ProcessOwnershipGuard } from './process-ownership';
import {
  RCON_ADMISSION_LOCK_TIMEOUT_MS,
  RCON_ADMISSION_STATEMENT_TIMEOUT_MS,
  RCON_BOOT_BARRIER_MS,
  RCON_START_POLICY_MAX_AGE_MS,
  type RconAdmissionOptions,
  RconAdmissionService,
  type RconReservation,
  RconStartConfirmationError,
  RconStartDeniedError,
  RconStateUnavailableError,
  RconTargetBusyError,
} from './rcon-admission.service';
import { buildServerTargetTuple, type ServerTargetTuple } from './target-identity';

const SERVER_A = '3f1c2a9e-7b04-4c11-9a2d-5e6f708192a3';
const SERVER_B = '7a2d4c6e-8f10-4b22-9c3d-1e5f7a9b0c2d';
const SERVER_C = '9c3d1e5f-2a4b-4c6d-8e0f-1a2b3c4d5e6f';
const CONTAINER_A = 'a'.repeat(64);
const CONTAINER_B = 'b'.repeat(64);
const CONTAINER_C = 'c'.repeat(64);

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

const makeRow = (id: string, containerId: string, overrides: Partial<Server> = {}): Server => ({
  id,
  name: 'Survival',
  provider: 'VANILLA',
  version: '1.21.1',
  port: 25565,
  containerId,
  status: 'RUNNING',
  maxPlayers: 20,
  difficulty: 'NORMAL',
  gamemode: 'SURVIVAL',
  pvp: true,
  memoryLimitMb: 2048,
  motd: null,
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: null,
  rconPassword: 'secret',
  ownerId: 'owner-1',
  accessType: 'OPEN',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

const tupleFor = (row: Server): ServerTargetTuple => {
  const tuple = buildServerTargetTuple(row);
  if (tuple === null) throw new Error('invalid target fixture');
  return tuple;
};

interface FakeDbOptions {
  row?: () => Server | undefined;
  rowGate?: Promise<void>;
  failTx?: Error;
  commitGate?: Promise<void>;
}

const makeFakeDb = (options: FakeDbOptions = {}) => {
  const queries: string[] = [];
  const dialect = new PgDialect();
  const execute = jest.fn(async (statement: SQL | string): Promise<Array<{ present: number }>> => {
    if (typeof statement === 'string') {
      queries.push(statement);
    } else {
      queries.push(dialect.sqlToQuery(statement).sql);
    }
    return [];
  });
  const selectFor = jest.fn(async () => {
    if (options.rowGate !== undefined) await options.rowGate;
    const row = options.row?.();
    return row === undefined ? [] : [row];
  });
  const select = jest.fn(() => ({
    from: jest.fn(() => ({
      where: jest.fn(() => ({
        for: selectFor,
      })),
    })),
  }));
  const tx = { execute, select };
  const transaction = jest.fn(async (callback: (txArg: typeof tx) => Promise<unknown>) => {
    const result = await callback(tx);
    if (options.failTx !== undefined) throw options.failTx;
    if (options.commitGate !== undefined) await options.commitGate;
    return result;
  });
  return {
    db: { transaction } as unknown as DrizzleDB,
    transaction,
    execute,
    selectFor,
    queries,
  };
};

const makeOwnership = (initialEpoch: number | null = 1) => {
  let epoch: number | null = initialEpoch;
  let admitting = initialEpoch !== null;
  const guard: ProcessOwnershipGuard = {
    canAdmit: () => admitting,
    get ownerEpoch() {
      return epoch;
    },
  };
  return {
    guard,
    setEpoch(next: number | null) {
      epoch = next;
    },
    setAdmitting(next: boolean) {
      admitting = next;
    },
  };
};

const build = (
  db: DrizzleDB,
  extra: Partial<RconAdmissionOptions> = {},
  ownership?: ProcessOwnershipGuard,
): RconAdmissionService =>
  new RconAdmissionService(
    ownership,
    { now: () => 1_000_000, bootStartedAt: 0, allowLegacyUnorderedReserve: true, ...extra },
    db,
  );

const readEnrollmentFor = (row: Server) => {
  const wallNow = Date.now();
  const input = makeSealedEnrollmentInput({
    serverId: row.id,
    containerId: row.containerId ?? '',
    startedAt: '2026-01-01T00:00:00.000000000Z',
    imageId: `sha256:${'a'.repeat(64)}`,
    onlineMode: row.onlineMode === true,
    approvedAtEpochMs: wallNow - 1_000,
    expiresAtEpochMs: wallNow + 600_000,
  });
  const { registry, handle } = makeSealedRegistryFor(input);
  const captured = captureSealedEnrollment(registry, handle, 'roster.list', wallNow, 1_000_000);
  if (!captured.ok) throw new Error(`enrollment capture failed: ${captured.reason}`);
  return { capture: captured.capture, registry };
};

const receiptFor = (
  reservation: RconReservation,
  overrides: Partial<TrustedReceiptSpec> = {},
): Promise<ExecutionReceipt> =>
  trustedExecutionReceipt(reservation, {
    phase: 'OUTCOME_UNKNOWN',
    runIdentity: '2026-01-01T00:00:00.000000000Z',
    execId: 'exec-1',
    ...overrides,
  });

describe('RconAdmissionService ordered reservation', () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('orders SET LOCAL budgets, 7332, server FOR UPDATE, fences and policy before installing the provisional record', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const rowGate = deferred();
    const order: string[] = [];
    const policy = jest.fn(async (_tx: unknown, _server: unknown) => {
      order.push('policy');
    });
    const fake = makeFakeDb({ row: () => row });
    fake.selectFor.mockImplementation(async () => {
      order.push('select-for-update');
      await rowGate.promise;
      return [row];
    });
    const admission = build(fake.db);

    const pending = admission.reserve(
      { lane: 'console', serverId: SERVER_A, expectedTarget: tupleFor(row) },
      policy,
    );
    await tick();
    expect(order).toEqual(['select-for-update']);
    rowGate.resolve();
    const outcome = await pending;

    expect(outcome.granted).toBe(true);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy.mock.calls[0]?.[1]).toEqual(row);
    expect(fake.queries[0]).toContain(
      `SET LOCAL lock_timeout = '${RCON_ADMISSION_LOCK_TIMEOUT_MS}ms'`,
    );
    expect(fake.queries[1]).toContain(
      `SET LOCAL statement_timeout = '${RCON_ADMISSION_STATEMENT_TIMEOUT_MS}ms'`,
    );
    expect(fake.queries[2]).toContain('pg_advisory_xact_lock');
    expect(fake.selectFor).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['select-for-update', 'policy']);
    expect(fake.queries.filter((query) => query.includes('server_backups'))).toHaveLength(1);
    expect(fake.queries.filter((query) => query.includes('server_restores'))).toHaveLength(1);
    expect(fake.queries.filter((query) => query.includes('server_file_operations'))).toHaveLength(
      1,
    );

    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconTargetBusyError,
    );
    if (!outcome.granted) throw new Error('expected grant');
    outcome.reservation.cancelUnused();
  });

  it('keeps the provisional record counted until commit acknowledgement and returns a handle only after it', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const commitGate = deferred();
    const fake = makeFakeDb({ row: () => row, commitGate: commitGate.promise });
    const admission = build(fake.db);

    const pending = admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    await tick();
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconTargetBusyError,
    );
    expect(() => admission.reserveSlot(SERVER_A, 'console')).toThrow('Console target busy');
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);

    commitGate.resolve();
    const outcome = await pending;
    expect(outcome.granted).toBe(true);
    if (!outcome.granted) throw new Error('expected grant');
    outcome.reservation.cancelUnused();
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();
  });

  it('re-reads capacity synchronously after all awaits: one of two waiters wins the last slot, the other denies without a fifth record', async () => {
    const rowB = makeRow(SERVER_B, CONTAINER_B);
    const rowC = makeRow(SERVER_C, CONTAINER_C);
    const gateFirst = deferred();
    const gateSecond = deferred();
    const rows = [rowB, rowC];
    let call = 0;
    const fake = makeFakeDb();
    fake.selectFor.mockImplementation(async () => {
      const index = call;
      call += 1;
      if (index === 0) await gateFirst.promise;
      else await gateSecond.promise;
      const row = rows[index];
      return row === undefined ? [] : [row];
    });
    const admission = build(fake.db);
    const prefilled = [
      admission.reserveSlot(SERVER_A, 'console'),
      admission.reserveSlot('e'.repeat(8) + '-0000-4000-8000-000000000001', 'telemetry'),
      admission.reserveSlot('e'.repeat(8) + '-0000-4000-8000-000000000002', 'console'),
    ];

    const first = admission.reserve({
      lane: 'console',
      serverId: SERVER_B,
      expectedTarget: tupleFor(rowB),
    });
    await tick();
    const second = admission.reserve({
      lane: 'console',
      serverId: SERVER_C,
      expectedTarget: tupleFor(rowC),
    });
    await tick();

    gateFirst.resolve();
    await tick();
    await tick();
    gateSecond.resolve();
    const outcomes = await Promise.all([first, second]);

    const admitted = outcomes.filter((outcome) => outcome.granted);
    const denied = outcomes.filter((outcome) => !outcome.granted);
    expect(admitted).toHaveLength(1);
    expect(denied).toEqual([{ granted: false, reason: 'capacity' }]);
    const fourthServer = 'e'.repeat(8) + '-0000-4000-8000-000000000003';
    expect(() => admission.reserveSlot(fourthServer, 'console')).toThrow(
      'Console rate limit exceeded',
    );
    for (const lease of prefilled) lease.cancelUnused();
    if (admitted[0]?.granted) admitted[0].reservation.cancelUnused();
  });

  it('denies a second lane on the same server after awaits and installs exactly one entry', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const gateFirst = deferred();
    const gateSecond = deferred();
    let call = 0;
    const fake = makeFakeDb();
    fake.selectFor.mockImplementation(async () => {
      const index = call;
      call += 1;
      if (index === 0) await gateFirst.promise;
      else await gateSecond.promise;
      return [row];
    });
    const admission = build(fake.db);

    const consolePending = admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    await tick();
    const telemetryPending = admission.reserve({
      lane: 'telemetry',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    await tick();

    gateFirst.resolve();
    await tick();
    await tick();
    gateSecond.resolve();
    const outcomes = await Promise.all([consolePending, telemetryPending]);
    const granted = outcomes.filter((outcome) => outcome.granted);
    const denied = outcomes.filter((outcome) => !outcome.granted);
    expect(granted).toHaveLength(1);
    expect(denied).toEqual([{ granted: false, reason: 'busy' }]);
    if (granted[0]?.granted) granted[0].reservation.cancelUnused();
  });

  it('revokes the generation and removes its own record on transaction rollback with no handle', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fake = makeFakeDb({ row: () => row, failTx: new Error('rollback') });
    const admission = build(fake.db, { maxPendingAdmissions: 1 });

    const outcome = await admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    expect(outcome).toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();
    // Semaphore was released by failed settlement: a later call is not denied busy.
    fake.selectFor.mockClear();
    const next = await admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    expect(fake.selectFor).toHaveBeenCalledTimes(1);
    expect(next).toEqual({ granted: false, reason: 'unavailable' });
  });

  it('keeps the provisional entry counted on unacknowledged commit, then revokes and removes only itself', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const commitGate = deferred();
    const fake = makeFakeDb({ row: () => row, commitGate: commitGate.promise });
    const admission = build(fake.db, { wallDeadlineMs: 25 });

    const outcome = await admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    expect(outcome).toEqual({ granted: false, reason: 'unavailable' });

    // While the commit acknowledgement is withheld, capacity stays charged.
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconTargetBusyError,
    );
    const competing = await admission.reserve({
      lane: 'telemetry',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
      deadline: 1_001_000,
    });
    expect(competing).toEqual({ granted: false, reason: 'busy' });

    commitGate.resolve();
    await tick();
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();

    // A successor record is untouched by the settled late invocation.
    const successor = await admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
      deadline: 1_001_000,
    });
    expect(successor.granted).toBe(true);
    if (successor.granted) successor.reservation.cancelUnused();
  });

  it('does not install a provisional record when ownership epoch changes or shutdown begins while waiting', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const gate = deferred();
    const ownership = makeOwnership(1);
    const fake = makeFakeDb({ row: () => row, rowGate: gate.promise });
    const admission = build(fake.db, {}, ownership.guard);
    const enrollment = readEnrollmentFor(row);

    const pending = admission.reserve({
      lane: 'playerRead',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
      sealedEnrollment: enrollment.capture,
      sealedEnrollmentRegistry: enrollment.registry,
    });
    await tick();
    ownership.setEpoch(2);
    gate.resolve();
    await expect(pending).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();

    const gate2 = deferred();
    const fake2 = makeFakeDb({ row: () => row, rowGate: gate2.promise });
    const admission2 = build(fake2.db);
    const second = admission2.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    await tick();
    admission2.beginShutdown();
    gate2.resolve();
    await expect(second).resolves.toEqual({ granted: false, reason: 'unavailable' });
  });

  it('denies an aborted waiter and leaves no record after its late callback settles', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const gate = deferred();
    const fake = makeFakeDb({ row: () => row, rowGate: gate.promise });
    const admission = build(fake.db);
    const controller = new AbortController();

    const pending = admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
      signal: controller.signal,
    });
    await tick();
    controller.abort();
    await expect(pending).resolves.toEqual({ granted: false, reason: 'unavailable' });
    gate.resolve();
    await tick();
    await tick();
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();
  });

  it('rethrows policy callback rejections without installing a record or returning a handle', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fake = makeFakeDb({ row: () => row });
    const admission = build(fake.db);
    const denial = new Error('policy denied');

    await expect(
      admission.reserve(
        { lane: 'console', serverId: SERVER_A, expectedTarget: tupleFor(row) },
        async () => {
          throw denial;
        },
      ),
    ).rejects.toBe(denial);
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).not.toThrow();
  });

  it('denies target tuple mismatches, non-RUNNING rows, malformed ids and saturated pre-admissions', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    let current: Server | undefined = row;
    const gate = deferred();
    const fake = makeFakeDb({ row: () => current, rowGate: gate.promise });
    const admission = build(fake.db, { maxPendingAdmissions: 1 });

    const first = admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    const saturated = await admission.reserve({
      lane: 'console',
      serverId: SERVER_B,
      expectedTarget: tupleFor(makeRow(SERVER_B, CONTAINER_B)),
    });
    expect(saturated).toEqual({ granted: false, reason: 'busy' });
    gate.resolve();
    const firstOutcome = await first;
    expect(firstOutcome.granted).toBe(true);
    if (firstOutcome.granted) firstOutcome.reservation.cancelUnused();

    await expect(
      admission.reserve({
        lane: 'console',
        serverId: SERVER_A,
        expectedTarget: tupleFor(makeRow(SERVER_A, CONTAINER_A, { motd: 'changed' })),
      }),
    ).resolves.toEqual({ granted: false, reason: 'target_unavailable' });

    current = makeRow(SERVER_A, CONTAINER_A, { status: 'STOPPED' });
    await expect(
      admission.reserve({
        lane: 'console',
        serverId: SERVER_A,
        expectedTarget: tupleFor(row),
      }),
    ).resolves.toEqual({ granted: false, reason: 'target_unavailable' });

    await expect(
      admission.reserve({
        lane: 'console',
        serverId: SERVER_A,
        expectedTarget: { ...tupleFor(row), containerId: 'short-container' },
      }),
    ).resolves.toEqual({ granted: false, reason: 'target_unavailable' });

    await expect(
      admission.reserve({
        lane: 'console',
        serverId: SERVER_A,
        expectedTarget: { ...tupleFor(row), id: SERVER_B },
      }),
    ).resolves.toEqual({ granted: false, reason: 'target_unavailable' });
  });

  it('rejects admission for a boot-held target and requires ownership to admit', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fake = makeFakeDb({ row: () => row });
    const ownership = makeOwnership(null);
    const admission = new RconAdmissionService(
      ownership.guard,
      { now: () => 1_000, bootStartedAt: 1_000 },
      fake.db,
    );
    await expect(
      admission.reserve({
        lane: 'console',
        serverId: SERVER_A,
        expectedTarget: tupleFor(row),
      }),
    ).resolves.toEqual({ granted: false, reason: 'unavailable' });
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconStateUnavailableError,
    );

    ownership.setAdmitting(true);
    admission.markProvisionedAfterBoot(SERVER_A);
    const granted = await admission.reserve({
      lane: 'console',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
    });
    expect(granted.granted).toBe(true);
    if (granted.granted) granted.reservation.cancelUnused();
  });

  it('assertTargetIdleInTx sees drain holds and never waits or touches the database', async () => {
    const fake = makeFakeDb();
    const admission = build(fake.db);
    const lease = admission.reserveSlot(SERVER_A, 'console');
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconTargetBusyError,
    );
    admission.handoff(lease);
    admission.finish(lease, await receiptFor(lease));
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_A)).toThrow(
      RconTargetBusyError,
    );
    admission.beginShutdown();
    expect(() => admission.assertTargetIdleInTx({} as never, SERVER_B)).toThrow(
      RconStateUnavailableError,
    );
    expect(fake.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it('orders pre-start confirmation locks/policy/intent after ACK and enforces the 250 ms start window and expiry', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fake = makeFakeDb({ row: () => row });
    let now = 1_000_000;
    const admission = new RconAdmissionService(
      undefined,
      { now: () => now, bootStartedAt: 0, allowLegacyUnorderedReserve: true },
      fake.db,
    );
    const lease = admission.reserveSlot(SERVER_A, 'console');
    const order: string[] = [];
    const policy = jest.fn(async (_tx: unknown, locked: unknown) => {
      order.push('policy');
      expect(locked).toEqual(row);
    });
    const intent = jest.fn(async () => {
      order.push('intent');
    });

    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).toThrow(
      RconStartDeniedError,
    );
    await admission.confirmBeforeStart(lease, policy, intent);
    expect(order).toEqual(['policy', 'intent']);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(intent).toHaveBeenCalledTimes(1);
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).toThrow(
      RconStartDeniedError,
    );

    admission.handoff(lease);
    now += RCON_START_POLICY_MAX_AGE_MS;
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).not.toThrow();
    expect(() => admission.assertStartAllowed(lease, Date.now() - 1)).toThrow(
      expect.objectContaining({ reason: 'session_expired' }),
    );
    now += 1;
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).toThrow(
      expect.objectContaining({ reason: 'stale_authorization' }),
    );
    lease.cancelUnused();
  });

  it('compares the exact sealed enrollment capture and expiry synchronously at the start edge', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fake = makeFakeDb({ row: () => row });
    const now = 1_000_000;
    let wall = 5_000_000;
    const admission = new RconAdmissionService(
      undefined,
      {
        now: () => now,
        wallNow: () => wall,
        bootStartedAt: 0,
        allowLegacyUnorderedReserve: true,
      },
      fake.db,
    );
    const wallAtCapture = wall;
    const makeCapture = (startedAt: string, enrollmentId: string, enrollmentRevision: string) => {
      const input = makeSealedEnrollmentInput({
        serverId: row.id,
        containerId: row.containerId ?? '',
        startedAt,
        imageId: `sha256:${'a'.repeat(64)}`,
        onlineMode: true,
        approvedAtEpochMs: wallAtCapture - 1_000,
        expiresAtEpochMs: wallAtCapture + 10_000,
        enrollmentId,
        enrollmentRevision,
      });
      const { registry, handle } = makeSealedRegistryFor(input);
      const captured = captureSealedEnrollment(registry, handle, 'roster.list', wallAtCapture, now);
      if (!captured.ok) throw new Error(`capture failed: ${captured.reason}`);
      return { capture: captured.capture, registry };
    };
    const capture = makeCapture(
      '2026-01-01T00:00:00.000000000Z',
      'fixture-enrollment-1',
      'enrollment-rev-1',
    );
    const swapped = makeCapture(
      '2026-02-02T00:00:00.000000000Z',
      'fixture-enrollment-2',
      'enrollment-rev-2',
    );
    const outcome = await admission.reserve({
      lane: 'playerRead',
      serverId: SERVER_A,
      expectedTarget: tupleFor(row),
      sealedEnrollment: capture.capture,
      sealedEnrollmentRegistry: capture.registry,
    });
    expect(outcome.granted).toBe(true);
    if (!outcome.granted) return;
    const lease = outcome.reservation;
    await admission.confirmBeforeStart(lease, async () => undefined);
    admission.handoff(lease);
    wall = wallAtCapture + 1;
    expect(() =>
      admission.assertStartAllowed(lease, Date.now() + 60_000, capture.capture),
    ).not.toThrow();
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000, swapped.capture)).toThrow(
      expect.objectContaining({ reason: 'enrollment_mismatch' }),
    );
    wall = wallAtCapture + 10_000;
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000, capture.capture)).toThrow(
      expect.objectContaining({ reason: 'enrollment_expired' }),
    );
    lease.cancelUnused();
  });

  it('keeps no start authorization when the confirmation commit is not yet acknowledged', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const commitGate = deferred();
    const fake = makeFakeDb({ row: () => row, commitGate: commitGate.promise });
    let now = 1_000_000;
    const admission = new RconAdmissionService(
      undefined,
      { now: () => now, bootStartedAt: 0, wallDeadlineMs: 25, allowLegacyUnorderedReserve: true },
      fake.db,
    );
    const lease = admission.reserveSlot(SERVER_A, 'console');

    await expect(
      admission.confirmBeforeStart(
        lease,
        async () => {
          now += 1;
        },
        async () => undefined,
      ),
    ).rejects.toBeInstanceOf(RconStartConfirmationError);
    commitGate.resolve();
    admission.handoff(lease);
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).toThrow(
      RconStartDeniedError,
    );
    lease.cancelUnused();
  });

  it('denies confirmation under a durable fence and rethrows policy rejections', async () => {
    const row = makeRow(SERVER_A, CONTAINER_A);
    const fenced = makeFakeDb({ row: () => row });
    fenced.execute.mockResolvedValue([{ present: 1 }]);
    const admissionFenced = new RconAdmissionService(
      undefined,
      { now: () => 1_000_000, bootStartedAt: 0, allowLegacyUnorderedReserve: true },
      fenced.db,
    );
    const fencedLease = admissionFenced.reserveSlot(SERVER_A, 'console');
    await expect(
      admissionFenced.confirmBeforeStart(fencedLease, async () => undefined),
    ).rejects.toBeInstanceOf(RconTargetBusyError);
    fencedLease.cancelUnused();

    const fake = makeFakeDb({ row: () => row });
    const admission = new RconAdmissionService(
      undefined,
      { now: () => 1_000_000, bootStartedAt: 0, allowLegacyUnorderedReserve: true },
      fake.db,
    );
    const lease = admission.reserveSlot(SERVER_A, 'console');
    const denial = new Error('policy denied');
    await expect(
      admission.confirmBeforeStart(lease, async () => {
        throw denial;
      }),
    ).rejects.toBe(denial);
    admission.handoff(lease);
    expect(() => admission.assertStartAllowed(lease, Date.now() + 60_000)).toThrow(
      RconStartDeniedError,
    );
    lease.cancelUnused();
  });

  it('falls back to production lock/statement/wall budgets for invalid option overrides', () => {
    const fake = makeFakeDb();
    const admission = new RconAdmissionService(
      undefined,
      {
        now: () => 0,
        bootStartedAt: 0,
        lockTimeoutMs: -5,
        statementTimeoutMs: 999_999,
        wallDeadlineMs: 0,
        maxPendingAdmissions: 1.5,
      },
      fake.db,
    );
    const internals = admission as unknown as Record<string, unknown>;
    expect(admission.bootNotBefore).toBe(RCON_BOOT_BARRIER_MS);
    expect(internals.lockTimeoutMs).toBe(RCON_ADMISSION_LOCK_TIMEOUT_MS);
    expect(internals.statementTimeoutMs).toBe(RCON_ADMISSION_STATEMENT_TIMEOUT_MS);
    expect(internals.wallDeadlineMs).toBe(2_000);
    expect(internals.maxPendingAdmissions).toBe(8);
  });
});
