/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { ConfigService } from '@nestjs/config';
import { ConsoleStartGateError } from 'src/console/console.errors';
import type { DrizzleDB } from 'src/db/db.module';
import type { ExecutionReceipt } from 'src/servers/execution-receipt';
import type { FenceTx } from 'src/servers/lifecycle-fence';
import {
  RCON_TRANSPORT_BUDGET_MS,
  type RconAdmissionService,
  RconStartConfirmationError,
  RconStartDeniedError,
  RconTargetBusyError,
} from 'src/servers/rcon-admission.service';
import { createSealedEnrollmentRegistryForTests } from '../../test/support/enrollment-registry-fixture';
import {
  type EnrollmentFixtureOptions,
  FIXTURE_APPROVED_AT_MS,
  makeApprovedRecordForEnrollment,
  makeEnrollmentBoundProof,
  makeSealedEnrollmentInput,
  makeSealedRegistryFor,
} from '../../test/support/player-read-enrollment-fixture';
import {
  type SealedEnrollmentHandle,
  type SealedEnrollmentInputV1,
  type SealedEnrollmentRegistry,
} from './evidence/sealed-enrollment';
import {
  type ApprovedCapabilityRecord,
  CapabilityLevel,
  PlayerProvider,
  type ProviderRuntimeProof,
} from './player-management';
import type { PlayerReadCaller, PlayerReadDockerSeam } from './player-read.service';
import { PlayerReadService } from './player-read.service';
import {
  type BoundReadProof,
  PlayerReadError,
  type PlayerReadOperation,
  type PlayerReadPreparedResponse,
  type PlayerReadProofResult,
  type PlayerReadProofSource,
  type PlayerReadResult,
  type PlayerReadTransportOptions,
  type PlayerReadTransportResult,
} from './player-read.types';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const CONTAINER_ID = 'a'.repeat(64);
const RUN_IDENTITY = '2026-01-01T00:00:00.000000000Z';
const FUTURE_EXPIRY = Date.now() + 600_000;
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const CONFIG_DIGEST = 'b'.repeat(64);
const BASE_WALL = FIXTURE_APPROVED_AT_MS + 1_000;
const BASE_MONO = 1_000;

const receipt = Object.freeze({}) as unknown as ExecutionReceipt;

const tupleFields = {
  id: SERVER_ID,
  containerId: CONTAINER_ID,
  status: 'RUNNING',
  provider: 'VANILLA',
  version: '1.21.1',
  port: 25565,
  maxPlayers: 20,
  difficulty: 'normal',
  gamemode: 'survival',
  pvp: true,
  memoryLimitMb: 1024,
  motd: 'hello',
  levelSeed: null,
  onlineMode: true,
  viewDistance: 10,
  allowFlight: false,
  worldPath: null,
};

interface PolicyRowOverrides {
  role?: string;
  status?: string;
  mustChangePassword?: boolean;
  visible?: boolean;
  hasPermission?: boolean;
  serverId?: string | null;
  serverStatus?: string | null;
  containerId?: string | null;
  provider?: string | null;
  version?: string | null;
  onlineMode?: boolean | null;
}

const policyRow = (overrides?: PolicyRowOverrides) => ({
  userId: USER_ID,
  role: overrides?.role ?? 'ADMIN',
  status: overrides?.status ?? 'ACTIVE',
  mustChangePassword: overrides?.mustChangePassword ?? false,
  serverId: overrides?.serverId === undefined ? SERVER_ID : overrides.serverId,
  serverStatus: overrides?.serverStatus === undefined ? 'RUNNING' : overrides.serverStatus,
  containerId: overrides?.containerId === undefined ? CONTAINER_ID : overrides.containerId,
  visible: overrides?.visible ?? true,
  hasPermission: overrides?.hasPermission ?? true,
  provider: overrides?.provider === undefined ? 'VANILLA' : overrides.provider,
  version: overrides?.version === undefined ? '1.21.1' : overrides.version,
  port: tupleFields.port,
  maxPlayers: tupleFields.maxPlayers,
  difficulty: tupleFields.difficulty,
  gamemode: tupleFields.gamemode,
  pvp: tupleFields.pvp,
  memoryLimitMb: tupleFields.memoryLimitMb,
  motd: tupleFields.motd,
  levelSeed: tupleFields.levelSeed,
  onlineMode: overrides?.onlineMode === undefined ? true : overrides.onlineMode,
  viewDistance: tupleFields.viewDistance,
  allowFlight: tupleFields.allowFlight,
  worldPath: tupleFields.worldPath,
});

const rosterSnapshot = (kind: PlayerReadOperation['kind'] = 'roster.list'): PlayerReadResult => {
  const observedAt = new Date('2026-01-01T00:00:01.000Z');
  if (kind === 'roster.list') {
    return Object.freeze({
      type: 'roster',
      count: 1,
      maxPlayers: 20,
      players: [Object.freeze({ name: 'Alice' })],
      observedAt,
    });
  }
  return Object.freeze({
    type: 'whitelist',
    players: [Object.freeze({ name: 'Alice' })],
    observedAt,
  });
};

interface Harness {
  service: PlayerReadService;
  admission: {
    assertTargetEligible: jest.Mock;
    reserve: jest.Mock;
    confirmBeforeStart: jest.Mock;
    handoff: jest.Mock;
    assertStartAllowed: jest.Mock;
    cancelUnused: jest.Mock;
    finish: jest.Mock;
    isShuttingDown: boolean;
    shutdownSignal: AbortSignal;
  };
  admissionState: {
    reserveOutcome: { granted: true; reservation: unknown } | { granted: false; reason: string };
    confirmError: unknown;
    startDenied: unknown;
  };
  leaseController: AbortController;
  shutdown: () => void;
  proofSource: { inspect: jest.Mock };
  docker: { executePlayerRead: jest.Mock };
  dockerState: {
    result: PlayerReadTransportResult;
    throwError: unknown;
    runBeforeStart: boolean;
    runAssertStart: boolean;
  };
  rows: { queue: unknown[][] };
  dbExecute: jest.Mock;
  db: DrizzleDB;
  enrollmentInput: SealedEnrollmentInputV1;
  handle: SealedEnrollmentHandle;
  registry: SealedEnrollmentRegistry;
  clockState: { wall: number; mono: number };
  proofProfile: ProviderRuntimeProof;
  approvedRecord: ApprovedCapabilityRecord;
  boundProof: (kind?: PlayerReadOperation['kind']) => BoundReadProof;
}

const makeHarness = (options?: {
  enabled?: boolean;
  approved?: readonly ApprovedCapabilityRecord[];
  caller?: PlayerReadCaller;
  enrollment?: Partial<EnrollmentFixtureOptions>;
  clock?: {
    wallNow?: () => number;
    monotonicNow?: () => number;
  };
}): Harness => {
  const enrollmentInput =
    options?.enrollment === undefined
      ? makeSealedEnrollmentInput({
          serverId: SERVER_ID,
          containerId: CONTAINER_ID,
          startedAt: RUN_IDENTITY,
          imageId: IMAGE_ID,
          runtimeConfigDigest: CONFIG_DIGEST,
          approvedAtEpochMs: FIXTURE_APPROVED_AT_MS,
          expiresAtEpochMs: FIXTURE_APPROVED_AT_MS + 60_000,
        })
      : makeSealedEnrollmentInput({
          serverId: SERVER_ID,
          containerId: CONTAINER_ID,
          startedAt: RUN_IDENTITY,
          imageId: IMAGE_ID,
          runtimeConfigDigest: CONFIG_DIGEST,
          approvedAtEpochMs: FIXTURE_APPROVED_AT_MS,
          expiresAtEpochMs: FIXTURE_APPROVED_AT_MS + 60_000,
          ...options.enrollment,
        });
  const { registry, handle } = makeSealedRegistryFor(enrollmentInput);
  const clockState = { wall: BASE_WALL, mono: BASE_MONO };
  const approvedRecord = makeApprovedRecordForEnrollment(enrollmentInput);
  const proofProfile = approvedRecord.proof;
  const boundProof = (kind: PlayerReadOperation['kind'] = 'roster.list'): BoundReadProof =>
    makeEnrollmentBoundProof({
      input: enrollmentInput,
      handle,
      kind,
      bindSource: `/mc-data/${SERVER_ID}`,
    });
  const rows = { queue: [] as unknown[][] };
  const dbExecute = jest.fn(async () => {
    const next = rows.queue.shift();
    return next ?? [policyRow()];
  });
  const tx = { execute: dbExecute } as unknown as FenceTx;
  const db = {
    execute: dbExecute,
    transaction: jest.fn(async (callback: (transaction: FenceTx) => Promise<unknown>) => {
      let budgetStatements = 0;
      const policyTx = {
        execute: jest.fn(async (_statement: unknown) => {
          if (budgetStatements < 2) {
            budgetStatements += 1;
            return [];
          }
          return dbExecute();
        }),
      } as unknown as FenceTx;
      return callback(policyTx);
    }),
  } as unknown as DrizzleDB;

  const leaseController = new AbortController();
  const shutdownController = new AbortController();
  const reservedLease = Object.freeze({
    serverId: SERVER_ID,
    lane: 'playerRead',
    generation: 1,
    ownerEpoch: null,
    deadline: 1_000_000,
    signal: leaseController.signal,
    cancelUnused: jest.fn(() => true),
    finish: jest.fn(),
  });
  const admissionState: {
    reserveOutcome: { granted: true; reservation: unknown } | { granted: false; reason: string };
    confirmError: unknown;
    startDenied: unknown;
  } = {
    reserveOutcome: { granted: true, reservation: reservedLease },
    confirmError: undefined,
    startDenied: undefined,
  };

  const admission = {
    assertTargetEligible: jest.fn(),
    reserve: jest.fn(
      async (request: unknown, checkPolicy?: (t: FenceTx, s: unknown) => Promise<void>) => {
        if (checkPolicy !== undefined) await checkPolicy(tx, tupleFields);
        return admissionState.reserveOutcome;
      },
    ),
    confirmBeforeStart: jest.fn(
      async (_lease: unknown, checkPolicy?: (t: FenceTx, s: unknown) => Promise<void>) => {
        if (admissionState.confirmError !== undefined) throw admissionState.confirmError;
        if (checkPolicy !== undefined) await checkPolicy(tx, tupleFields);
      },
    ),
    handoff: jest.fn(),
    assertStartAllowed: jest.fn(() => {
      if (admissionState.startDenied !== undefined) throw admissionState.startDenied;
    }),
    cancelUnused: jest.fn(() => true),
    finish: jest.fn(),
    isShuttingDown: false,
    shutdownSignal: shutdownController.signal,
  };

  const proofSource = {
    inspect: jest.fn(async (_target: unknown, kind: PlayerReadOperation['kind']) => ({
      ok: true,
      proof: boundProof(kind),
    })),
  };

  const dockerState = {
    result: { ok: true, snapshot: rosterSnapshot(), receipt } as PlayerReadTransportResult,
    throwError: undefined as unknown,
    runBeforeStart: true,
    runAssertStart: true,
  };
  const docker = {
    executePlayerRead: jest.fn(
      async (
        _target: unknown,
        _operation: unknown,
        transportOptions: PlayerReadTransportOptions,
      ) => {
        if (dockerState.runBeforeStart) await transportOptions.beforeStart();
        if (dockerState.runAssertStart) transportOptions.assertStartAllowed();
        if (dockerState.throwError !== undefined) throw dockerState.throwError;
        return dockerState.result;
      },
    ),
  };

  const configService = new ConfigService({
    SERVER_PLAYER_MANAGEMENT_ENABLED: options?.enabled === false ? 'false' : 'true',
  });
  const service = new PlayerReadService(
    configService,
    admission as unknown as RconAdmissionService,
    proofSource as unknown as PlayerReadProofSource,
    docker as unknown as PlayerReadDockerSeam,
    db,
    options?.approved ?? [approvedRecord],
    registry,
    {
      wallNow: options?.clock?.wallNow ?? (() => clockState.wall),
      monotonicNow: options?.clock?.monotonicNow ?? (() => clockState.mono),
    },
  );

  return {
    service,
    admission,
    admissionState,
    leaseController,
    shutdown: (): void => {
      admission.isShuttingDown = true;
      if (!shutdownController.signal.aborted) shutdownController.abort('shutdown');
      if (!leaseController.signal.aborted) leaseController.abort('shutdown');
    },
    proofSource,
    docker,
    dockerState,
    rows,
    dbExecute,
    db,
    enrollmentInput,
    handle,
    registry,
    clockState,
    proofProfile,
    approvedRecord,
    boundProof,
  };
};

const caller: PlayerReadCaller = { userId: USER_ID, accessExpiresAtEpochMs: FUTURE_EXPIRY };
const roster: PlayerReadOperation = { kind: 'roster.list' };
const whitelist: PlayerReadOperation = { kind: 'whitelist.list' };

const expectRejection = async (promise: Promise<unknown>, reason: string): Promise<void> => {
  await expect(promise).rejects.toBeInstanceOf(PlayerReadError);
  await promise.catch((error: PlayerReadError) => {
    expect(error.reason).toBe(reason);
    expect(error.message).toBe(`Player read rejected: ${reason}`);
  });
};

const readVia = async (
  service: PlayerReadService,
  principal: PlayerReadCaller,
  serverId: string,
  operation: PlayerReadOperation,
  extraOptions?: { signal?: AbortSignal },
): Promise<PlayerReadPreparedResponse> => {
  const releases: PlayerReadPreparedResponse[] = [];
  await service.executePlayerRead(principal, serverId, operation, {
    ...extraOptions,
    release: (prepared) => {
      releases.push(prepared);
    },
  });
  if (releases.length !== 1) throw new Error('expected exactly one release');
  const released = releases[0];
  if (released === undefined) throw new Error('expected release');
  return released;
};

describe('PlayerReadService gating and policy', () => {
  it('rejects flag-off before any DB, proof, admission or Docker work', async () => {
    const h = makeHarness({ enabled: false });
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'flag_off');
    expect(h.dbExecute).not.toHaveBeenCalled();
    expect(h.proofSource.inspect).not.toHaveBeenCalled();
    expect(h.admission.reserve).not.toHaveBeenCalled();
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('rejects every non-read or malformed operation before any side effect', async () => {
    const h = makeHarness();
    for (const bad of [
      { kind: 'whitelist.add', name: 'Alice' },
      { kind: 'kick', name: 'Alice' },
      { kind: 'roster.list', extra: 1 },
      null,
      {},
    ]) {
      await expectRejection(
        readVia(h.service, caller, SERVER_ID, bad as unknown as PlayerReadOperation),
        'unsupported',
      );
    }
    expect(h.dbExecute).not.toHaveBeenCalled();
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('rejects missing/expired credentials, non-canonical ids and hidden or forbidden callers', async () => {
    const h = makeHarness();
    await expectRejection(
      readVia(h.service, { userId: USER_ID }, SERVER_ID, roster),
      'session_expired',
    );
    expect(h.dbExecute).not.toHaveBeenCalled();
    await expectRejection(
      readVia(
        h.service,
        { userId: USER_ID, accessExpiresAtEpochMs: Date.now() - 1 },
        SERVER_ID,
        roster,
      ),
      'session_expired',
    );
    h.rows.queue.push([policyRow({ visible: true, serverId: null, serverStatus: null })]);
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'not_found');
    h.rows.queue.push([policyRow({ role: 'MOD', hasPermission: false })]);
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'forbidden');
    h.rows.queue.push([policyRow({ serverStatus: 'STOPPED' })]);
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'target_unavailable');
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('rejects non-canonical serverId/userId before the initial policy query', async () => {
    const h = makeHarness();
    for (const badServerId of [
      '',
      'not-a-uuid',
      'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      `${SERVER_ID} `,
    ]) {
      await expectRejection(readVia(h.service, caller, badServerId, roster), 'not_found');
    }
    for (const badUserId of [
      '',
      'not-a-uuid',
      'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      ` ${USER_ID}`,
    ]) {
      await expectRejection(
        readVia(
          h.service,
          { userId: badUserId, accessExpiresAtEpochMs: FUTURE_EXPIRY },
          SERVER_ID,
          roster,
        ),
        'session_expired',
      );
    }
    expect(h.dbExecute).not.toHaveBeenCalled();
    expect(h.proofSource.inspect).not.toHaveBeenCalled();
    expect(h.admission.reserve).not.toHaveBeenCalled();
  });

  it('fails closed when the admission boot/ownership gate rejects', async () => {
    const h = makeHarness();
    h.admission.assertTargetEligible.mockImplementation(() => {
      throw new Error('boot');
    });
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'unavailable');
    expect(h.proofSource.inspect).not.toHaveBeenCalled();
    expect(h.admission.reserve).not.toHaveBeenCalled();
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
  });
});

describe('PlayerReadService proof and evidence gates', () => {
  it('maps under-ticket proof failures with cancelUnused and zero Docker', async () => {
    for (const [proofResult, expected] of [
      [{ ok: false, reason: 'unsupported' }, 'unsupported'],
      [{ ok: false, reason: 'target_changed' }, 'target_changed'],
      [{ ok: false, reason: 'unavailable' }, 'unavailable'],
    ] as const) {
      const h = makeHarness();
      h.proofSource.inspect.mockResolvedValueOnce(proofResult as PlayerReadProofResult);
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), expected);
      expect(h.admission.reserve).toHaveBeenCalledTimes(1);
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    }
    const h = makeHarness();
    h.proofSource.inspect.mockRejectedValueOnce(new Error('daemon'));
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'unavailable');
    expect(h.admission.reserve).toHaveBeenCalledTimes(1);
    expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('never admits synthetic, provisional, unapproved or overridden evidence', async () => {
    const base = makeHarness();
    const approvedRecord = base.approvedRecord;
    const proofProfile = base.proofProfile;
    const noEvidence = makeHarness({ approved: [] });
    await expectRejection(readVia(noEvidence.service, caller, SERVER_ID, roster), 'unsupported');
    expect(noEvidence.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(noEvidence.docker.executePlayerRead).not.toHaveBeenCalled();

    for (const record of [
      { ...approvedRecord, level: CapabilityLevel.PROVISIONAL_UNVERIFIED },
      {
        ...approvedRecord,
        evidence: {
          ...approvedRecord.evidence,
          source: 'SYNTHETIC_FIXTURE' as const,
          realProducerProof: false,
        },
      },
      {
        ...approvedRecord,
        evidence: { ...approvedRecord.evidence, source: 'SYNTHETIC_FIXTURE' as const },
      },
      { ...approvedRecord, proof: { ...proofProfile, modifiedOrOverridden: true } },
      { ...approvedRecord, proof: { ...proofProfile, configDigest: 'c'.repeat(64) } },
      { ...approvedRecord, proof: { ...proofProfile, runtimeIdentity: 'other' } },
      { ...approvedRecord, proof: { ...proofProfile, evidenceVersion: 1 } as never },
      { ...approvedRecord, operations: ['whitelist.list'] as const },
    ]) {
      const h = makeHarness({ approved: [record] });
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'unsupported');
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    }

    const overridden = makeHarness();
    const overriddenProof = overridden.boundProof();
    overridden.proofSource.inspect.mockResolvedValueOnce({
      ok: true,
      proof: {
        ...overriddenProof,
        profile: {
          ...overriddenProof.profile,
          proof: { ...overridden.proofProfile, modifiedOrOverridden: true },
        },
      },
    });
    await expectRejection(readVia(overridden.service, caller, SERVER_ID, roster), 'target_changed');
    expect(overridden.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(overridden.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('rejects bound proof that is missing fields or inconsistent with the DB tuple', async () => {
    for (const mutate of [
      (h: Harness) => ({ ...h.boundProof(), serverId: '33333333-3333-4333-8333-333333333333' }),
      (h: Harness) => ({ ...h.boundProof(), containerId: 'b'.repeat(64) }),
      (h: Harness) => h.boundProof('whitelist.list'),
      (h: Harness) => ({ ...h.boundProof(), evidenceRevision: '' }),
      (h: Harness) => ({ ...h.boundProof(), runIdentity: '2026-01-01T00:00:00.000Z' }),
      (h: Harness) => ({ ...h.boundProof(), version: '1.20.0' }),
      (h: Harness) => ({ ...h.boundProof(), provider: PlayerProvider.PAPER }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, managedLabel: 'false' as 'true' },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, running: false as true },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, dataMountDestination: '/other' as '/data' },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        profile: {
          ...h.boundProof().profile,
          proof: { ...h.proofProfile, mode: 'OFFLINE' as const },
        },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, imageId: `sha256:${'f'.repeat(64)}` },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, effectiveConfigDigest: 'f'.repeat(64) },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: { ...h.boundProof().runtime, dataMountSource: '/arbitrary/mount' },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        runtime: {
          ...h.boundProof().runtime,
          extra: 'field',
        } as unknown as BoundReadProof['runtime'],
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        profile: {
          ...h.boundProof().profile,
          proof: { ...h.proofProfile, extra: true } as unknown as typeof h.proofProfile,
        },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        profile: {
          ...h.boundProof().profile,
          proof: { ...h.proofProfile, artifactIdentity: `sha256:${'f'.repeat(64)}` },
        },
      }),
      (h: Harness) => ({
        ...h.boundProof(),
        profile: {
          ...h.boundProof().profile,
          proof: { ...h.proofProfile, evidenceVersion: 1 } as never,
        },
      }),
    ] as Array<(h: Harness) => BoundReadProof>) {
      const h = makeHarness();
      h.proofSource.inspect.mockResolvedValueOnce({ ok: true, proof: mutate(h) });
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'target_changed');
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    }
  });
});

describe('PlayerReadService admission and transport', () => {
  it('runs the ordered playerRead lane, handoff, start gate and returns the typed snapshot', async () => {
    const h = makeHarness();
    const result = await readVia(h.service, caller, SERVER_ID, roster);
    expect(result.kind).toBe('roster.list');
    expect(result.byteLength).toBeLessThanOrEqual(4_096);
    expect(JSON.parse(result.body)).toEqual({
      count: 1,
      maxPlayers: 20,
      players: [{ name: 'Alice' }],
      observedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(result.body).not.toContain('"type"');
    const reserveRequest = h.admission.reserve.mock.calls[0]?.[0];
    expect(reserveRequest).toMatchObject({ lane: 'playerRead', serverId: SERVER_ID });
    expect(reserveRequest.expectedTarget).toMatchObject(tupleFields);
    expect(h.admission.confirmBeforeStart).toHaveBeenCalledTimes(1);
    expect(h.admission.confirmBeforeStart.mock.calls[0]?.length).toBe(2);
    expect(h.proofSource.inspect).toHaveBeenCalledTimes(3);
    expect(h.admission.handoff).toHaveBeenCalledTimes(1);
    const proofOrder = h.proofSource.inspect.mock.invocationCallOrder;
    const reserveOrder = h.admission.reserve.mock.invocationCallOrder[0] ?? 0;
    const executeOrder = h.docker.executePlayerRead.mock.invocationCallOrder[0] ?? 0;
    const confirmOrder = h.admission.confirmBeforeStart.mock.invocationCallOrder[0] ?? 0;
    const handoffOrder = h.admission.handoff.mock.invocationCallOrder[0] ?? 0;
    expect(proofOrder).toHaveLength(3);
    // Under-ticket proof after reserve and before executePlayerRead/ExecCreate.
    expect(proofOrder[0]).toBeGreaterThan(reserveOrder);
    expect(proofOrder[0]).toBeLessThan(executeOrder);
    // Pre-start proof inside beforeStart, before confirmBeforeStart and handoff.
    expect(proofOrder[1]).toBeGreaterThan(executeOrder);
    expect(proofOrder[1]).toBeLessThan(confirmOrder);
    expect(confirmOrder).toBeLessThan(handoffOrder);
    expect(h.admission.assertStartAllowed).toHaveBeenCalledWith(
      expect.anything(),
      FUTURE_EXPIRY,
      expect.anything(),
    );
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
    const transportCall = h.docker.executePlayerRead.mock.calls[0];
    expect(transportCall?.[0]).toMatchObject({
      serverId: SERVER_ID,
      localContainerId: CONTAINER_ID,
    });
    expect(transportCall?.[1]).toEqual({ kind: 'roster.list' });
    expect(transportCall?.[2].expectedRunIdentity).toBe(RUN_IDENTITY);
    expect(h.admission.cancelUnused).not.toHaveBeenCalled();
  });

  it('supports the whitelist read through ADMIN-only policy with the same lane', async () => {
    const h = makeHarness();
    h.dockerState.result = { ok: true, snapshot: rosterSnapshot('whitelist.list'), receipt };
    const result = await readVia(h.service, caller, SERVER_ID, whitelist);
    expect(result.kind).toBe('whitelist.list');
    expect(JSON.parse(result.body)).toEqual({
      players: [{ name: 'Alice' }],
      observedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(h.admission.reserve.mock.calls[0]?.[0].lane).toBe('playerRead');
  });

  it('maps reservation denials to typed reasons without Docker work', async () => {
    for (const [reason, expected] of [
      ['busy', 'busy'],
      ['capacity', 'capacity'],
      ['target_unavailable', 'target_unavailable'],
      ['unavailable', 'unavailable'],
    ] as const) {
      const h = makeHarness();
      h.admissionState.reserveOutcome = { granted: false, reason };
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), expected);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    }
  });

  it('denies under-ticket drift with zero Docker and pre-start drift before confirm/handoff', async () => {
    const underTicket = makeHarness();
    const underDrifted = { ...underTicket.boundProof(), evidenceRevision: 'fixture-revision-2' };
    underTicket.proofSource.inspect.mockResolvedValueOnce({ ok: true, proof: underDrifted });
    await expectRejection(
      readVia(underTicket.service, caller, SERVER_ID, roster),
      'target_changed',
    );
    expect(underTicket.admission.reserve).toHaveBeenCalledTimes(1);
    expect(underTicket.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(underTicket.admission.confirmBeforeStart).not.toHaveBeenCalled();
    expect(underTicket.docker.executePlayerRead).not.toHaveBeenCalled();

    const h = makeHarness();
    const drifted = { ...h.boundProof(), evidenceRevision: 'fixture-revision-2' };
    h.proofSource.inspect
      .mockResolvedValueOnce({ ok: true, proof: h.boundProof() })
      .mockResolvedValueOnce({ ok: true, proof: drifted })
      .mockResolvedValue({ ok: true, proof: h.boundProof() });
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'target_changed');
    expect(h.admission.confirmBeforeStart).not.toHaveBeenCalled();
    expect(h.admission.handoff).not.toHaveBeenCalled();
    expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(h.docker.executePlayerRead).toHaveBeenCalledTimes(1);

    const missing = makeHarness();
    missing.proofSource.inspect
      .mockResolvedValueOnce({ ok: true, proof: missing.boundProof() })
      .mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    await expectRejection(readVia(missing.service, caller, SERVER_ID, roster), 'unavailable');
    expect(missing.admission.confirmBeforeStart).not.toHaveBeenCalled();
    expect(missing.admission.handoff).not.toHaveBeenCalled();
  });

  it('maps confirmation, busy, handoff and start-gate failures without releasing capacity', async () => {
    const confirmMissing = makeHarness();
    confirmMissing.admissionState.confirmError = new RconStartConfirmationError('target_missing');
    await expectRejection(readVia(confirmMissing.service, caller, SERVER_ID, roster), 'not_found');
    expect(confirmMissing.admission.handoff).not.toHaveBeenCalled();

    const confirmBusy = makeHarness();
    confirmBusy.admissionState.confirmError = new RconTargetBusyError();
    await expectRejection(readVia(confirmBusy.service, caller, SERVER_ID, roster), 'busy');

    const handoff = makeHarness();
    handoff.admission.handoff.mockImplementation(() => {
      throw new Error('invalid');
    });
    await expectRejection(readVia(handoff.service, caller, SERVER_ID, roster), 'unavailable');
    expect(handoff.admission.cancelUnused).toHaveBeenCalledTimes(1);

    const started = makeHarness();
    started.dockerState.runAssertStart = false;
    started.admissionState.startDenied = new RconStartDeniedError('session_expired');
    started.docker.executePlayerRead.mockImplementation(
      async (_t: unknown, _o: unknown, opts: PlayerReadTransportOptions) => {
        await opts.beforeStart();
        try {
          opts.assertStartAllowed();
        } catch (error) {
          if (error instanceof ConsoleStartGateError) {
            return {
              ok: false,
              failure: { reason: error.reason, phase: 'not_started' },
              receipt,
            } as PlayerReadTransportResult;
          }
          throw error;
        }
        return started.dockerState.result;
      },
    );
    await expectRejection(readVia(started.service, caller, SERVER_ID, roster), 'session_expired');
    expect(started.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
  });

  it('maps transport failures and unknown receipts to typed rejections', async () => {
    for (const [failureReason, expected] of [
      ['malformed', 'malformed'],
      ['invalid_stream', 'malformed'],
      ['timeout', 'timeout'],
      ['target_changed', 'target_changed'],
      ['unsupported', 'unsupported'],
      ['daemon_unavailable', 'unavailable'],
      ['rcon_failed', 'unavailable'],
      ['authorization_stale', 'unavailable'],
      ['authorization_unavailable', 'unavailable'],
    ] as const) {
      const h = makeHarness();
      h.dockerState.result = {
        ok: false,
        failure: { reason: failureReason, phase: 'finished' },
        receipt,
      };
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), expected);
      expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
    }
  });

  it('withholds the snapshot when policy or proof is revoked after the reply', async () => {
    const revoked = makeHarness();
    revoked.rows.queue.push(
      [policyRow()],
      [policyRow()],
      [policyRow()],
      [policyRow({ role: 'ADMIN', visible: false, serverId: null, serverStatus: null })],
    );
    await expectRejection(readVia(revoked.service, caller, SERVER_ID, roster), 'not_found');
    expect(revoked.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);

    const forbidden = makeHarness();
    forbidden.rows.queue.push(
      [policyRow()],
      [policyRow()],
      [policyRow()],
      [policyRow({ role: 'MOD', hasPermission: false })],
    );
    await expectRejection(readVia(forbidden.service, caller, SERVER_ID, roster), 'forbidden');

    const revokedGrant = makeHarness();
    revokedGrant.rows.queue.push(
      [policyRow()],
      [policyRow()],
      [policyRow()],
      [policyRow({ role: 'MOD', hasPermission: false })],
    );
    await expectRejection(readVia(revokedGrant.service, caller, SERVER_ID, whitelist), 'forbidden');

    const drifted = makeHarness();
    drifted.proofSource.inspect
      .mockResolvedValueOnce({ ok: true, proof: drifted.boundProof() })
      .mockResolvedValueOnce({ ok: true, proof: drifted.boundProof() })
      .mockResolvedValueOnce({
        ok: true,
        proof: { ...drifted.boundProof(), evidenceRevision: 'fixture-revision-2' },
      });
    await expectRejection(readVia(drifted.service, caller, SERVER_ID, roster), 'target_changed');

    const uncertain = makeHarness();
    uncertain.rows.queue.push([policyRow()], [policyRow()], [policyRow()]);
    uncertain.dbExecute.mockImplementation(async () => {
      const next = uncertain.rows.queue.shift();
      if (next !== undefined) return next;
      throw new Error('db down');
    });
    await expectRejection(readVia(uncertain.service, caller, SERVER_ID, roster), 'unavailable');
  });

  it('never leaks names, raw output or payloads in rejections', async () => {
    const h = makeHarness();
    h.dockerState.result = {
      ok: false,
      failure: { reason: 'malformed', phase: 'finished' },
      receipt,
    };
    const error = await readVia(h.service, caller, SERVER_ID, roster).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlayerReadError);
    expect(JSON.stringify(error)).not.toContain('Alice');
    expect(String(error)).toBe('PlayerReadError: Player read rejected: malformed');
    expect(JSON.stringify(error)).not.toContain('There are');
    const success = await (() => {
      const ok = makeHarness();
      return readVia(ok.service, caller, SERVER_ID, roster);
    })();
    expect(JSON.stringify(success)).not.toContain('\\u001b[0m');
    expect(success).not.toHaveProperty('stdout');
  });

  describe('bounded invocation budget', () => {
    const flushMicrotasks = async (): Promise<void> => {
      for (let index = 0; index < 100; index += 1) await Promise.resolve();
    };
    const waitForCalls = async (mock: jest.Mock, count: number): Promise<void> => {
      for (let index = 0; index < 500 && mock.mock.calls.length < count; index += 1) {
        await Promise.resolve();
      }
      expect(mock.mock.calls.length).toBe(count);
    };

    afterEach(() => {
      jest.useRealTimers();
    });

    it('settles a stalled under-ticket proof on the invocation deadline and releases with cancelUnused', async () => {
      jest.useFakeTimers();
      const h = makeHarness();
      let proofSignal: AbortSignal | undefined;
      h.proofSource.inspect.mockImplementation((_target, _kind, signal: AbortSignal) => {
        proofSignal = signal;
        return new Promise<PlayerReadProofResult>(() => undefined);
      });
      const pending = readVia(h.service, caller, SERVER_ID, roster);
      const rejection = expectRejection(pending, 'unavailable');
      await waitForCalls(h.proofSource.inspect, 1);
      await jest.advanceTimersByTimeAsync(RCON_TRANSPORT_BUDGET_MS);
      await rejection;
      expect(proofSignal?.aborted).toBe(true);
      expect(h.admission.reserve).toHaveBeenCalledTimes(1);
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('settles a stalled beforeStart proof on the deadline and releases with cancelUnused', async () => {
      jest.useFakeTimers();
      const h = makeHarness();
      let beforeStartSignal: AbortSignal | undefined;
      h.proofSource.inspect
        .mockResolvedValueOnce({ ok: true, proof: h.boundProof() })
        .mockImplementationOnce((_target, _kind, signal: AbortSignal) => {
          beforeStartSignal = signal;
          return new Promise<PlayerReadProofResult>(() => undefined);
        });
      const pending = readVia(h.service, caller, SERVER_ID, roster);
      const rejection = expectRejection(pending, 'unavailable');
      await waitForCalls(h.proofSource.inspect, 2);
      await jest.advanceTimersByTimeAsync(RCON_TRANSPORT_BUDGET_MS);
      await rejection;
      expect(beforeStartSignal?.aborted).toBe(true);
      expect(h.admission.handoff).not.toHaveBeenCalled();
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.admission.finish).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('settles a stalled after-reply proof on the deadline and finishes the receipt', async () => {
      jest.useFakeTimers();
      const h = makeHarness();
      h.proofSource.inspect
        .mockResolvedValueOnce({ ok: true, proof: h.boundProof() })
        .mockResolvedValueOnce({ ok: true, proof: h.boundProof() })
        .mockImplementationOnce(() => new Promise<PlayerReadProofResult>(() => undefined));
      const pending = readVia(h.service, caller, SERVER_ID, roster);
      const rejection = expectRejection(pending, 'unavailable');
      await waitForCalls(h.proofSource.inspect, 3);
      await jest.advanceTimersByTimeAsync(RCON_TRANSPORT_BUDGET_MS);
      await rejection;
      expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('aborts a stalled under-ticket proof on shutdown and releases with cancelUnused', async () => {
      const h = makeHarness();
      let proofSignal: AbortSignal | undefined;
      h.proofSource.inspect.mockImplementation((_target, _kind, signal: AbortSignal) => {
        proofSignal = signal;
        return new Promise<PlayerReadProofResult>(() => undefined);
      });
      const pending = readVia(h.service, caller, SERVER_ID, roster);
      const rejection = expectRejection(pending, 'unavailable');
      await waitForCalls(h.proofSource.inspect, 1);
      h.shutdown();
      await rejection;
      expect(proofSignal?.aborted).toBe(true);
      expect(h.admission.reserve).toHaveBeenCalledTimes(1);
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
      await flushMicrotasks();
    });

    it('aborts a stalled beforeStart proof on shutdown and releases with cancelUnused', async () => {
      const h = makeHarness();
      let beforeStartSignal: AbortSignal | undefined;
      h.proofSource.inspect
        .mockResolvedValueOnce({ ok: true, proof: h.boundProof() })
        .mockImplementationOnce((_target, _kind, signal: AbortSignal) => {
          beforeStartSignal = signal;
          return new Promise<PlayerReadProofResult>(() => undefined);
        });
      const pending = readVia(h.service, caller, SERVER_ID, roster);
      const rejection = expectRejection(pending, 'unavailable');
      await waitForCalls(h.proofSource.inspect, 2);
      h.shutdown();
      await rejection;
      expect(beforeStartSignal?.aborted).toBe(true);
      expect(h.admission.handoff).not.toHaveBeenCalled();
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PlayerReadService sealed enrollment binding, clocks and expiry', () => {
  it('rejects mixed enrollment records, portable digest drift and missing sealed enrollment', async () => {
    const foreign = makeHarness();
    const mutations: Array<[string, (h: Harness) => BoundReadProof]> = [
      ['enrollment id', (h) => ({ ...h.boundProof(), enrollmentId: 'other-enrollment' })],
      ['enrollment revision', (h) => ({ ...h.boundProof(), enrollmentRevision: 'other-revision' })],
      [
        'enrollment expiry',
        (h) => ({
          ...h.boundProof(),
          enrollmentExpiresAtEpochMs: h.boundProof().enrollmentExpiresAtEpochMs + 1,
        }),
      ],
      ['profile revision', (h) => ({ ...h.boundProof(), profileRevision: 'other-profile-rev' })],
      [
        'startup envelope digest',
        (h) => ({ ...h.boundProof(), startupEnvelopeDigest: 'f'.repeat(64) }),
      ],
      ['foreign registry handle', (h) => ({ ...h.boundProof(), enrollmentHandle: foreign.handle })],
      [
        'portable profile digest',
        (h) => ({
          ...h.boundProof(),
          profile: {
            ...h.boundProof().profile,
            proof: { ...h.proofProfile, configDigest: 'c'.repeat(64) },
          },
        }),
      ],
    ];
    for (const [, mutate] of mutations) {
      const h = makeHarness();
      h.proofSource.inspect.mockResolvedValueOnce({ ok: true, proof: mutate(h) });
      await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'enrollment_mismatch');
      expect(h.admission.reserve).toHaveBeenCalledTimes(1);
      expect(h.admission.cancelUnused).toHaveBeenCalledTimes(1);
      expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    }

    const runtimeDrift = makeHarness();
    runtimeDrift.proofSource.inspect.mockResolvedValueOnce({
      ok: true,
      proof: {
        ...runtimeDrift.boundProof(),
        runtime: {
          ...runtimeDrift.boundProof().runtime,
          effectiveConfigDigest: 'f'.repeat(64),
        },
      },
    });
    await expectRejection(
      readVia(runtimeDrift.service, caller, SERVER_ID, roster),
      'target_changed',
    );
    expect(runtimeDrift.admission.reserve).toHaveBeenCalledTimes(1);
    expect(runtimeDrift.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(runtimeDrift.docker.executePlayerRead).not.toHaveBeenCalled();

    const emptyBase = makeHarness();
    const emptyService = new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      emptyBase.admission as unknown as RconAdmissionService,
      emptyBase.proofSource as unknown as PlayerReadProofSource,
      emptyBase.docker as unknown as PlayerReadDockerSeam,
      emptyBase.db,
      [emptyBase.approvedRecord],
      createSealedEnrollmentRegistryForTests([]),
      {
        wallNow: () => emptyBase.clockState.wall,
        monotonicNow: () => emptyBase.clockState.mono,
      },
    );
    process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = 'true';
    process.env.PLAYER_READ_SEALED_ENROLLMENT = JSON.stringify(emptyBase.enrollmentInput);
    try {
      await expectRejection(readVia(emptyService, caller, SERVER_ID, roster), 'unsupported');
    } finally {
      delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
      delete process.env.PLAYER_READ_SEALED_ENROLLMENT;
    }
    expect(emptyBase.admission.reserve).not.toHaveBeenCalled();
    expect(emptyBase.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('denies expiry during under-ticket proof and after reserve with zero exec', async () => {
    const duringProof = makeHarness();
    duringProof.proofSource.inspect.mockImplementationOnce(async () => {
      duringProof.clockState.wall = duringProof.enrollmentInput.expiresAtEpochMs;
      return { ok: true, proof: duringProof.boundProof() };
    });
    await expectRejection(
      readVia(duringProof.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    expect(duringProof.admission.reserve).toHaveBeenCalledTimes(1);
    expect(duringProof.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(duringProof.admission.finish).not.toHaveBeenCalled();
    expect(duringProof.admission.confirmBeforeStart).not.toHaveBeenCalled();
    expect(duringProof.docker.executePlayerRead).not.toHaveBeenCalled();

    const afterReserve = makeHarness();
    const outcome = afterReserve.admissionState.reserveOutcome;
    afterReserve.admission.reserve.mockImplementation(async () => {
      afterReserve.clockState.wall = afterReserve.enrollmentInput.expiresAtEpochMs;
      return outcome;
    });
    await expectRejection(
      readVia(afterReserve.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    expect(afterReserve.admission.reserve).toHaveBeenCalledTimes(1);
    expect(afterReserve.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(afterReserve.admission.finish).not.toHaveBeenCalled();
    expect(afterReserve.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('denies expiry at the exact immediate pre-exec.start gate with zero starts', async () => {
    const h = makeHarness();
    let startCalls = 0;
    h.docker.executePlayerRead.mockImplementation(
      async (_target: unknown, _operation: unknown, opts: PlayerReadTransportOptions) => {
        await opts.beforeStart();
        h.clockState.wall = h.enrollmentInput.expiresAtEpochMs;
        try {
          opts.assertStartAllowed();
        } catch (error) {
          if (error instanceof ConsoleStartGateError) {
            return {
              ok: false,
              failure: { reason: error.reason, phase: 'not_started' },
              receipt,
            } as PlayerReadTransportResult;
          }
          throw error;
        }
        startCalls += 1;
        return h.dockerState.result;
      },
    );
    await expectRejection(readVia(h.service, caller, SERVER_ID, roster), 'enrollment_expired');
    expect(h.admission.handoff).toHaveBeenCalledTimes(1);
    expect(h.admission.assertStartAllowed).not.toHaveBeenCalled();
    expect(startCalls).toBe(0);
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
  });

  it('withholds the snapshot when enrollment expires after start or reply before release', async () => {
    const h = makeHarness();
    h.docker.executePlayerRead.mockImplementation(
      async (_target: unknown, _operation: unknown, opts: PlayerReadTransportOptions) => {
        await opts.beforeStart();
        opts.assertStartAllowed();
        h.clockState.wall = h.enrollmentInput.expiresAtEpochMs;
        return h.dockerState.result;
      },
    );
    const error = await readVia(h.service, caller, SERVER_ID, roster).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PlayerReadError);
    expect((error as PlayerReadError).reason).toBe('enrollment_expired');
    expect(JSON.stringify(error)).not.toContain('Alice');
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
  });

  it('allows just before both clock cuts and denies exact wall and monotonic equality', async () => {
    const beforeCuts = makeHarness();
    beforeCuts.clockState.wall = beforeCuts.enrollmentInput.expiresAtEpochMs - 1;
    const beforeResult = await readVia(beforeCuts.service, caller, SERVER_ID, roster);
    expect(JSON.parse(beforeResult.body)).toMatchObject({ count: 1 });

    const exactWall = makeHarness();
    exactWall.clockState.wall = exactWall.enrollmentInput.expiresAtEpochMs;
    await expectRejection(
      readVia(exactWall.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    expect(exactWall.admission.reserve).not.toHaveBeenCalled();

    const exactMono = makeHarness();
    exactMono.clockState.wall = exactMono.enrollmentInput.expiresAtEpochMs - 10_000;
    const monoCut = BASE_MONO + 10_000;
    exactMono.proofSource.inspect.mockImplementationOnce(async () => {
      exactMono.clockState.mono = monoCut;
      return { ok: true, proof: exactMono.boundProof() };
    });
    await expectRejection(
      readVia(exactMono.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    expect(exactMono.admission.reserve).toHaveBeenCalledTimes(1);
    expect(exactMono.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(exactMono.docker.executePlayerRead).not.toHaveBeenCalled();
  });

  it('fails closed on clock regression or invalid samples and never revives after rollback', async () => {
    const monoRegression = makeHarness();
    monoRegression.proofSource.inspect.mockImplementationOnce(async () => {
      monoRegression.clockState.mono = BASE_MONO - 1;
      return { ok: true, proof: monoRegression.boundProof() };
    });
    await expectRejection(
      readVia(monoRegression.service, caller, SERVER_ID, roster),
      'enrollment_clock_untrusted',
    );
    expect(monoRegression.admission.reserve).toHaveBeenCalledTimes(1);
    expect(monoRegression.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(monoRegression.docker.executePlayerRead).not.toHaveBeenCalled();

    const wallRegression = makeHarness();
    wallRegression.proofSource.inspect.mockImplementationOnce(async () => {
      wallRegression.clockState.wall = BASE_WALL - 1;
      return { ok: true, proof: wallRegression.boundProof() };
    });
    await expectRejection(
      readVia(wallRegression.service, caller, SERVER_ID, roster),
      'enrollment_clock_untrusted',
    );
    expect(wallRegression.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(wallRegression.docker.executePlayerRead).not.toHaveBeenCalled();

    const invalidSample = makeHarness();
    invalidSample.proofSource.inspect.mockImplementationOnce(async () => {
      invalidSample.clockState.mono = Number.NaN;
      return { ok: true, proof: invalidSample.boundProof() };
    });
    await expectRejection(
      readVia(invalidSample.service, caller, SERVER_ID, roster),
      'enrollment_clock_untrusted',
    );
    expect(invalidSample.admission.cancelUnused).toHaveBeenCalledTimes(1);
    expect(invalidSample.docker.executePlayerRead).not.toHaveBeenCalled();

    const latched = makeHarness();
    latched.proofSource.inspect.mockImplementationOnce(async () => {
      latched.clockState.wall = latched.enrollmentInput.expiresAtEpochMs;
      return { ok: true, proof: latched.boundProof() };
    });
    await expectRejection(
      readVia(latched.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    latched.clockState.wall = BASE_WALL;
    latched.clockState.mono = BASE_MONO;
    await expectRejection(
      readVia(latched.service, caller, SERVER_ID, roster),
      'enrollment_expired',
    );
    expect(latched.docker.executePlayerRead).not.toHaveBeenCalled();
  });
});

describe('PlayerReadService synchronous release sink and final boundary', () => {
  it('denies expiry exactly after the reply recheck and before the sink with zero output', async () => {
    const baseline = makeHarness();
    let baselineWallCalls = 0;
    baseline.clockState.wall = BASE_WALL;
    const baselineClock = {
      wallNow: () => {
        baselineWallCalls += 1;
        return BASE_WALL;
      },
      monotonicNow: () => BASE_MONO,
    };
    const baselineService = new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      baseline.admission as unknown as RconAdmissionService,
      baseline.proofSource as unknown as PlayerReadProofSource,
      baseline.docker as unknown as PlayerReadDockerSeam,
      baseline.db,
      [baseline.approvedRecord],
      baseline.registry,
      baselineClock,
    );
    await readVia(baselineService, caller, SERVER_ID, roster);
    expect(baselineWallCalls).toBeGreaterThan(0);

    const h = makeHarness();
    let wallCalls = 0;
    const boundaryClock = {
      wallNow: () => {
        wallCalls += 1;
        return wallCalls === baselineWallCalls ? h.enrollmentInput.expiresAtEpochMs : BASE_WALL;
      },
      monotonicNow: () => BASE_MONO,
    };
    const sinkCalls: unknown[] = [];
    const service = new PlayerReadService(
      new ConfigService({ SERVER_PLAYER_MANAGEMENT_ENABLED: 'true' }),
      h.admission as unknown as RconAdmissionService,
      h.proofSource as unknown as PlayerReadProofSource,
      h.docker as unknown as PlayerReadDockerSeam,
      h.db,
      [h.approvedRecord],
      h.registry,
      boundaryClock,
    );
    const error = await service
      .executePlayerRead(caller, SERVER_ID, roster, {
        release: (prepared) => {
          sinkCalls.push(prepared);
        },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlayerReadError);
    expect((error as PlayerReadError).reason).toBe('enrollment_expired');
    expect(sinkCalls).toHaveLength(0);
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
    expect(JSON.stringify(error)).not.toContain('Alice');
  });

  it('invokes the trusted sink synchronously while the ticket is still held, before finish settlement', async () => {
    const h = makeHarness();
    const events: string[] = [];
    h.admission.finish.mockImplementation(() => {
      events.push('finish');
    });
    const releases: PlayerReadPreparedResponse[] = [];
    let finishCallsAtRelease = -1;
    await h.service.executePlayerRead(caller, SERVER_ID, roster, {
      release: (prepared) => {
        finishCallsAtRelease = h.admission.finish.mock.calls.length;
        events.push('release');
        releases.push(prepared);
      },
    });
    expect(events).toEqual(['release', 'finish']);
    expect(finishCallsAtRelease).toBe(0);
    expect(releases).toHaveLength(1);
    const released = releases[0];
    expect(released).not.toBeUndefined();
    expect(released?.byteLength).toBeLessThanOrEqual(4_096);
    expect(Object.isFrozen(released)).toBe(true);
    expect(JSON.parse(released?.body ?? '{}')).toEqual({
      count: 1,
      maxPlayers: 20,
      players: [{ name: 'Alice' }],
      observedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
    expect(h.admission.cancelUnused).not.toHaveBeenCalled();
  });

  it('fails closed when the sink throws without releasing the slot twice or leaking the error', async () => {
    const h = makeHarness();
    const error = await h.service
      .executePlayerRead(caller, SERVER_ID, roster, {
        release: () => {
          throw new Error('sink failure with Alice secret');
        },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlayerReadError);
    expect((error as PlayerReadError).reason).toBe('unavailable');
    expect(String(error)).toBe('PlayerReadError: Player read rejected: unavailable');
    expect(JSON.stringify(error)).not.toContain('Alice');
    expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
    expect(h.admission.cancelUnused).not.toHaveBeenCalled();
  });

  it('withholds malformed or oversized prepared responses and never calls the sink', async () => {
    const malformed = makeHarness();
    malformed.dockerState.result = {
      ok: true,
      snapshot: Object.freeze({
        type: 'roster',
        count: 1,
        maxPlayers: 20,
        players: [{ name: 'Alice' }, { name: 'Bob' }],
        observedAt: new Date('2026-01-01T00:00:01.000Z'),
      }),
      receipt,
    };
    const sink = jest.fn();
    await expectRejection(
      malformed.service.executePlayerRead(caller, SERVER_ID, roster, { release: sink }),
      'malformed',
    );
    expect(sink).not.toHaveBeenCalled();
    expect(malformed.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);

    const badNames = makeHarness();
    badNames.dockerState.result = {
      ok: true,
      snapshot: Object.freeze({
        type: 'roster',
        count: 1,
        maxPlayers: 20,
        players: [{ name: 'bad name with spaces' }],
        observedAt: new Date('2026-01-01T00:00:01.000Z'),
      }),
      receipt,
    };
    await expectRejection(
      badNames.service.executePlayerRead(caller, SERVER_ID, roster, { release: sink }),
      'malformed',
    );
    expect(sink).not.toHaveBeenCalled();
    expect(badNames.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
  });

  it('never calls the sink on transport failure or unknown hold and settles the receipt', async () => {
    for (const phase of ['not_started', 'finished', 'unknown'] as const) {
      const h = makeHarness();
      const sink = jest.fn();
      h.dockerState.result = {
        ok: false,
        failure: { reason: phase === 'unknown' ? 'rcon_failed' : 'malformed', phase },
        receipt,
      };
      await expect(
        h.service.executePlayerRead(caller, SERVER_ID, roster, { release: sink }),
      ).rejects.toBeInstanceOf(PlayerReadError);
      expect(sink).not.toHaveBeenCalled();
      expect(h.admission.finish).toHaveBeenCalledWith(expect.anything(), receipt);
      expect(h.admission.cancelUnused).not.toHaveBeenCalled();
    }
  });

  it('requires a trusted release sink and refuses missing or non-function sinks before any work', async () => {
    const h = makeHarness();
    await expectRejection(
      h.service.executePlayerRead(caller, SERVER_ID, roster, {
        release: undefined,
      } as unknown as Parameters<PlayerReadService['executePlayerRead']>[3]),
      'unavailable',
    );
    expect(h.dbExecute).not.toHaveBeenCalled();
    expect(h.docker.executePlayerRead).not.toHaveBeenCalled();
    const off = makeHarness({ enabled: false });
    await expectRejection(
      off.service.executePlayerRead(caller, SERVER_ID, roster, {
        release: undefined,
      } as unknown as Parameters<PlayerReadService['executePlayerRead']>[3]),
      'flag_off',
    );
  });
});
