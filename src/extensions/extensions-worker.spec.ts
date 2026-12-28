/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion */

import { performance } from 'node:perf_hooks';
import { ConfigService } from '@nestjs/config';
import { RconTargetBusyError } from '../servers/rcon-admission.service';
import { type ExtensionsBootSnapshot } from './extensions.config';
import {
  evaluateExtensionDispatchResources,
  evaluateExtensionWorkerSlot,
} from './extensions.resources';
import {
  canFailPreEffect,
  dispatchRefusalForCustody,
  dispatchRefusalForResources,
  dispatchRefusalForTransition,
  dispatchRefusalReason,
  EXTENSIONS_DISPATCH_FRESHNESS_MS,
  evaluateExtensionOperationLease,
  evaluateWorkerTransition,
  isDispatchEvidenceFresh,
  isEffectInspectionBound,
} from './extensions-dispatch';
import { ExtensionsDrainState } from './extensions-drain';
import {
  classifyExpiredOperationState,
  EXTENSION_OPERATION_REASONS,
  EXTENSIONS_MAX_OPERATION_ATTEMPTS,
  type ExtensionOperationReason,
  evaluateExtensionOperationTransition,
  extensionWorkerSlotKey,
} from './extensions-operation-state';
import { ExtensionsWorkerService, type ExtensionWorkerLease } from './extensions-worker.service';

const boot = (writesEnabled: boolean): ExtensionsBootSnapshot => ({
  enabled: true,
  writesRequested: writesEnabled,
  writesEnabled,
  controlDir: '/run/minepanel/extensions-v1',
  warnings: [],
});

const operationRow = (overrides: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  serverId: '00000000-0000-4000-8000-000000000002',
  enrollmentId: '00000000-0000-4000-8000-000000000003',
  actorId: '00000000-0000-4000-8000-000000000004',
  action: 'install',
  packageId: '00000000-0000-4000-8000-000000000005',
  releaseId: '00000000-0000-4000-8000-000000000006',
  backupId: null,
  state: 'ADMITTED',
  attempts: 0,
  incarnation: null,
  live: false,
  accessLive: true,
  deadlineWithinAccess: true,
  deadlineAt: null,
  requestId: null,
  catalogRevision: null,
  targetContainerId: null,
  workerSlotKey: 'b'.repeat(64),
  ...overrides,
});

interface WorkerDoubles {
  readonly service: ExtensionsWorkerService;
  readonly execute: jest.Mock;
  readonly transaction: jest.Mock;
  readonly drain: ExtensionsDrainState;
  readonly auditRecord: jest.Mock;
  readonly eventEmit: jest.Mock;
}

const buildWorker = (options: {
  readonly writesEnabled: boolean;
  readonly results?: unknown[];
  readonly drained?: boolean;
  readonly admissionError?: Error;
}): WorkerDoubles => {
  const queue = [...(options.results ?? [])];
  const execute = jest.fn().mockImplementation(async () => (queue.length > 0 ? queue.shift() : []));
  const transaction: jest.Mock = jest.fn(
    async (callback: (tx: { execute: jest.Mock }) => Promise<void>): Promise<void> =>
      callback({ execute }),
  );
  const auditRecord = jest.fn().mockResolvedValue(undefined);
  const eventEmit = jest.fn().mockResolvedValue(undefined);
  const drain = new ExtensionsDrainState();
  if (options.drained === true) drain.drain();
  const dbDouble = { execute, transaction };
  // SAFETY: the double implements the exact Drizzle methods the worker calls.
  const db = dbDouble as never;
  const extensionsDouble = {};
  // SAFETY: the double stands in for ExtensionsService in pure refusal paths.
  const extensions = extensionsDouble as never;
  const fenceDouble = { custody: jest.fn().mockResolvedValue({ kind: 'unconfigured' }) };
  // SAFETY: the double implements ExtensionsFenceService.custody for this spec.
  const fence = fenceDouble as never;
  const auditDouble = { record: auditRecord };
  // SAFETY: the double implements AuditService.record for this unit test.
  const audit = auditDouble as never;
  const eventsDouble = { emit: eventEmit };
  // SAFETY: the double implements SystemEventsService.emit for this unit test.
  const events = eventsDouble as never;
  const service = new ExtensionsWorkerService(
    db,
    new ConfigService({}),
    extensions,
    fence,
    drain,
    audit,
    events,
    boot(options.writesEnabled),
    undefined,
  );
  if (options.admissionError !== undefined) {
    const error = options.admissionError;
    const admissionDouble = {
      assertTargetIdleInTx: jest.fn().mockImplementation(() => {
        throw error;
      }),
    };
    // SAFETY: the double implements RconAdmissionService.assertTargetIdleInTx.
    const admission = admissionDouble as never;
    const guarded = new ExtensionsWorkerService(
      db,
      new ConfigService({}),
      extensions,
      fence,
      drain,
      audit,
      events,
      boot(options.writesEnabled),
      admission,
    );
    return { service: guarded, execute, transaction, drain, auditRecord, eventEmit };
  }
  return { service, execute, transaction, drain, auditRecord, eventEmit };
};

const lease = (overrides: Partial<ExtensionWorkerLease> = {}): ExtensionWorkerLease => ({
  operationId: '00000000-0000-4000-8000-000000000001',
  serverId: '00000000-0000-4000-8000-000000000002',
  actorId: '00000000-0000-4000-8000-000000000004',
  state: 'ADMITTED',
  incarnation: 'a'.repeat(64),
  attempts: 1,
  expiresAt: '2026-12-27T13:00:00.000Z',
  ...overrides,
});

describe('Gate B worker state machine (pure)', () => {
  it('allows only the bounded forward transitions and keeps terminal states immutable', () => {
    expect(evaluateExtensionOperationTransition('ADMITTED', 'STAGED')).toEqual({ ok: true });
    expect(evaluateExtensionOperationTransition('STAGED', 'PUBLISH_INTENT')).toEqual({ ok: true });
    expect(evaluateExtensionOperationTransition('PUBLISH_INTENT', 'RUNNING')).toEqual({ ok: true });
    expect(evaluateExtensionOperationTransition('PUBLISH_INTENT', 'SUCCEEDED')).toEqual({
      ok: true,
    });
    expect(evaluateExtensionOperationTransition('PUBLISH_INTENT', 'FAILED')).toEqual({ ok: true });
    expect(evaluateExtensionOperationTransition('ADMITTED', 'PUBLISH_INTENT')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('ADMITTED', 'SUCCEEDED')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('STAGED', 'SUCCEEDED')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('RUNNING', 'STAGED')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('AMBIGUOUS', 'FAILED')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('AMBIGUOUS', 'RESOLVED')).toEqual({ ok: true });
    for (const terminal of ['SUCCEEDED', 'FAILED', 'RESOLVED'] as const) {
      expect(evaluateExtensionOperationTransition(terminal, 'AMBIENT_PLACEHOLDER')).toEqual({
        ok: false,
        reason: 'INVALID_STATE',
      });
      expect(evaluateExtensionOperationTransition(terminal, 'AMBIGUOUS')).toEqual({
        ok: false,
        reason: 'TERMINAL_STATE',
      });
      expect(evaluateExtensionOperationTransition(terminal, 'RESOLVED')).toEqual({
        ok: false,
        reason: 'TERMINAL_STATE',
      });
    }
    expect(evaluateWorkerTransition('ADMITTED', 'STAGED')).toEqual({ ok: true });
    expect(evaluateWorkerTransition('FAILED', 'STAGED')).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(evaluateWorkerTransition('ADMITTED', 'RUNNING')).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    expect(canFailPreEffect('ADMITTED')).toBe(true);
    expect(canFailPreEffect('STAGED')).toBe(true);
    expect(canFailPreEffect('PUBLISH_INTENT')).toBe(true);
    expect(canFailPreEffect('RUNNING')).toBe(false);
    expect(canFailPreEffect('SUCCEEDED')).toBe(false);
    expect(canFailPreEffect('FAILED')).toBe(false);
    expect(canFailPreEffect('RESOLVED')).toBe(false);
  });

  it('refuses a stale or expired lease before any CAS can run', () => {
    const expected = { state: 'ADMITTED' as const, attempts: 2, incarnation: 'b'.repeat(64) };
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'ADMITTED',
        attempts: 2,
        incarnation: 'b'.repeat(64),
        live: true,
      }),
    ).toEqual({ ok: true });
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'ADMITTED',
        attempts: 1,
        incarnation: 'b'.repeat(64),
        live: true,
      }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'ADMITTED',
        attempts: 2,
        incarnation: 'c'.repeat(64),
        live: true,
      }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'STAGED',
        attempts: 2,
        incarnation: 'b'.repeat(64),
        live: true,
      }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'ADMITTED',
        attempts: 2,
        incarnation: 'b'.repeat(64),
        live: false,
      }),
    ).toEqual({ ok: false, refusal: 'LEASE_EXPIRED' });
    expect(
      evaluateExtensionOperationLease(expected, {
        state: 'ADMITTED',
        attempts: 2,
        incarnation: null,
        live: false,
      }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
  });

  it('classifies expired states: pre-intent FAILED, post-intent AMBIGUOUS, terminal untouched', () => {
    expect(classifyExpiredOperationState('ADMITTED')).toBe('FAILED');
    expect(classifyExpiredOperationState('STAGED')).toBe('FAILED');
    expect(classifyExpiredOperationState('PUBLISH_INTENT')).toBe('AMBIGUOUS');
    expect(classifyExpiredOperationState('RUNNING')).toBe('AMBIGUOUS');
    expect(classifyExpiredOperationState('AMBIGUOUS')).toBeNull();
    expect(classifyExpiredOperationState('SUCCEEDED')).toBeNull();
    expect(classifyExpiredOperationState('FAILED')).toBeNull();
    expect(classifyExpiredOperationState('RESOLVED')).toBeNull();
    expect(EXTENSIONS_MAX_OPERATION_ATTEMPTS).toBe(4);
  });
});

describe('Gate B dispatch refusal matrix (pure)', () => {
  it('maps every dispatch refusal to a bounded operation reason or an unsettleable state', () => {
    expect(dispatchRefusalReason('WRITES_DISABLED')).toBeNull();
    expect(dispatchRefusalReason('LEASE_EXPIRED')).toBeNull();
    expect(dispatchRefusalReason('OPERATION_STALE')).toBeNull();
    expect(dispatchRefusalReason('HOST_DRAIN')).toBe('HOST_DRAIN');
    expect(dispatchRefusalReason('AUTHORITY_LOST')).toBe('AUTHORITY_LOST');
    expect(dispatchRefusalReason('CATALOG_STALE')).toBe('CATALOG_STALE');
    expect(dispatchRefusalReason('CATALOG_UNAVAILABLE')).toBe('CATALOG_UNAVAILABLE');
    expect(dispatchRefusalReason('APPROVAL_REQUIRED')).toBe('APPROVAL_REQUIRED');
    expect(dispatchRefusalReason('HOST_CUSTODY')).toBe('HOST_CUSTODY');
    expect(dispatchRefusalReason('BACKUP_REQUIRED')).toBe('BACKUP_REQUIRED');
    expect(dispatchRefusalReason('TARGET_CHANGED')).toBe('TARGET_CHANGED');
    expect(dispatchRefusalReason('TARGET_BUSY')).toBe('TARGET_BUSY');
    expect(dispatchRefusalReason('WORKER_LANE')).toBe('WORKER_LANE');
    expect(dispatchRefusalReason('INSUFFICIENT_RESOURCES')).toBe('INSUFFICIENT_RESOURCES');
    for (const reason of ['LEASE_EXPIRED', 'CATALOG_STALE'] as const) {
      expect(EXTENSION_OPERATION_REASONS).toContain(reason);
    }
  });

  it('classifies custody, transition and resource refusals fail-closed', () => {
    expect(
      dispatchRefusalForCustody({ kind: 'enrolled', state: 'active', hold: false }),
    ).toBeNull();
    expect(dispatchRefusalForCustody({ kind: 'enrolled', state: 'active', hold: true })).toBe(
      'HOST_CUSTODY',
    );
    expect(dispatchRefusalForCustody({ kind: 'enrolled', state: 'retiring', hold: false })).toBe(
      'HOST_CUSTODY',
    );
    expect(dispatchRefusalForCustody({ kind: 'enrolled', state: 'retired', hold: false })).toBe(
      'HOST_CUSTODY',
    );
    expect(dispatchRefusalForCustody({ kind: 'unenrolled' })).toBe('HOST_CUSTODY');
    expect(dispatchRefusalForCustody({ kind: 'unconfigured' })).toBe('HOST_CUSTODY');
    expect(dispatchRefusalForCustody({ kind: 'unavailable' })).toBe('HOST_CUSTODY');
    expect(dispatchRefusalForCustody({ kind: 'quarantined' })).toBe('HOST_CUSTODY');

    expect(dispatchRefusalForTransition(['RELEASE_NOT_APPROVED'])).toBe('APPROVAL_REQUIRED');
    expect(dispatchRefusalForTransition(['APPROVAL_REQUIRED'])).toBe('APPROVAL_REQUIRED');
    expect(dispatchRefusalForTransition(['BACKUP_REQUIRED'])).toBe('BACKUP_REQUIRED');
    expect(dispatchRefusalForTransition(['SLOT_CAP'])).toBe('INSUFFICIENT_RESOURCES');
    expect(dispatchRefusalForTransition(['ACTIVE_CAP'])).toBe('INSUFFICIENT_RESOURCES');
    expect(dispatchRefusalForTransition(['DEPENDENCY_UNSATISFIED'])).toBe('TARGET_CHANGED');
    expect(dispatchRefusalForTransition(['CONFLICT_DETECTED'])).toBe('TARGET_CHANGED');
    expect(dispatchRefusalForTransition(['PROFILE_MISMATCH'])).toBe('TARGET_CHANGED');
    expect(dispatchRefusalForTransition(['INVALID_INPUT'])).toBe('TARGET_CHANGED');

    expect(dispatchRefusalForResources({ ok: true })).toBeNull();
    expect(dispatchRefusalForResources({ ok: false, reasons: ['WORKER_LANE'] })).toBe(
      'WORKER_LANE',
    );
    expect(dispatchRefusalForResources({ ok: false, reasons: ['SLOT_CAP'] })).toBe(
      'INSUFFICIENT_RESOURCES',
    );
  });

  it('reuses the Gate A ceiling seam for the worker lane and dispatch counters', () => {
    expect(evaluateExtensionWorkerSlot(0)).toEqual({ ok: true });
    expect(evaluateExtensionWorkerSlot(1)).toEqual({ ok: false, reasons: ['WORKER_LANE'] });
    expect(evaluateExtensionWorkerSlot(-1)).toEqual({ ok: false, reasons: ['WORKER_LANE'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 4,
        slots: 24,
        activeJars: 16,
        jarBytes: 32 * 1024 * 1024,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: true });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 5,
        slots: 24,
        activeJars: 16,
        jarBytes: 1024,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: false, reasons: ['ENROLLED_CAP'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 1,
        slots: 25,
        activeJars: 16,
        jarBytes: 1024,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: false, reasons: ['SLOT_CAP'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 1,
        slots: 1,
        activeJars: 17,
        jarBytes: 1024,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: false, reasons: ['ACTIVE_JAR_CAP'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 1,
        slots: 1,
        activeJars: 1,
        jarBytes: 32 * 1024 * 1024 + 1,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: false, reasons: ['JAR_SIZE'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: 1,
        slots: 1,
        activeJars: 1,
        jarBytes: 1024,
        activeWorkers: 1,
      }),
    ).toEqual({ ok: false, reasons: ['WORKER_LANE'] });
    expect(
      evaluateExtensionDispatchResources({
        enrolledServers: -1,
        slots: 1,
        activeJars: 1,
        jarBytes: 1024,
        activeWorkers: 0,
      }),
    ).toEqual({ ok: false, reasons: ['JAR_SIZE'] });
  });

  it('applies the bounded 250 ms freshness rule to dispatch evidence', () => {
    expect(EXTENSIONS_DISPATCH_FRESHNESS_MS).toBe(250);
    expect(isDispatchEvidenceFresh(1000, 1000)).toBe(true);
    expect(isDispatchEvidenceFresh(1000, 1250)).toBe(true);
    expect(isDispatchEvidenceFresh(1000, 1251)).toBe(false);
    expect(isDispatchEvidenceFresh(1000, 999)).toBe(false);
    expect(isDispatchEvidenceFresh(Number.NaN, 1000)).toBe(false);
    expect(isDispatchEvidenceFresh(1000, Number.NaN)).toBe(false);
    // The publish boundary accepts an attempt-scoped inspection proof only for
    // the exact operation/attempt/incarnation, server, package/slot, release,
    // policy, catalog context, digest, length, profile and receipt identity.
    const proof = {
      operationId: '00000000-0000-4000-8000-000000000001',
      serverId: '00000000-0000-4000-8000-000000000002',
      attempts: 2,
      incarnation: 'a'.repeat(64),
      packageId: '00000000-0000-4000-8000-000000000003',
      releaseId: '00000000-0000-4000-8000-000000000004',
      policy: 'extensions-inspect-v1',
      catalogSha256: 'c'.repeat(64),
      slotSha256: 'a'.repeat(64),
      slotBytes: 2048,
      profile: 'paper' as 'paper' | 'fabric',
      receiptSha256: 'e'.repeat(64),
    };
    const expected = { ...proof };
    expect(isEffectInspectionBound(proof, expected)).toBe(true);
    const mismatches: Array<Partial<typeof proof>> = [
      { operationId: 'other' },
      { serverId: 'other' },
      { attempts: 3 },
      { incarnation: 'b'.repeat(64) },
      { packageId: '00000000-0000-4000-8000-000000000099' },
      { releaseId: '00000000-0000-4000-8000-000000000099' },
      { policy: 'other-policy' },
      { catalogSha256: 'd'.repeat(64) },
      { slotSha256: 'b'.repeat(64) },
      { slotBytes: 2049 },
      { profile: 'fabric' as const },
      { receiptSha256: 'f'.repeat(64) },
    ];
    for (const mismatch of mismatches) {
      expect(isEffectInspectionBound({ ...proof, ...mismatch }, expected)).toBe(false);
    }
    expect(EXTENSION_OPERATION_REASONS).toContain('ARTIFACT_REJECTED');
    expect(EXTENSION_OPERATION_REASONS).toContain('INSPECTOR_UNAVAILABLE');
  });
});

describe('Gate B drain and worker service refusals (unit)', () => {
  it('tracks host drain state without mutating anything', () => {
    const drain = new ExtensionsDrainState();
    expect(drain.isDrained()).toBe(false);
    expect(drain.snapshot()).toEqual({ drained: false, reason: null });
    drain.drain('catalog-rotation');
    expect(drain.isDrained()).toBe(true);
    expect(drain.snapshot()).toEqual({ drained: true, reason: 'catalog-rotation' });
    drain.resume();
    expect(drain.isDrained()).toBe(false);
    expect(drain.snapshot()).toEqual({ drained: false, reason: null });
  });

  it('refuses every worker entry point with zero DB work when writes are off or drained', async () => {
    const writesOff = buildWorker({ writesEnabled: false });
    expect(await writesOff.service.claim(lease().operationId)).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(await writesOff.service.advance(lease(), 'STAGED')).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(await writesOff.service.failPreEffect(lease(), 'CATALOG_STALE')).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(await writesOff.service.recheckDispatch(lease())).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(await writesOff.service.settlePreEffectRefusal(lease())).toEqual({
      refusal: 'WRITES_DISABLED',
      settled: false,
      state: null,
      reason: null,
    });
    expect(await writesOff.service.runWatchdog()).toEqual({
      examined: 0,
      failed: 0,
      ambiguous: 0,
    });
    expect(writesOff.execute).not.toHaveBeenCalled();
    expect(writesOff.transaction).not.toHaveBeenCalled();
    expect(writesOff.auditRecord).not.toHaveBeenCalled();
    expect(writesOff.eventEmit).not.toHaveBeenCalled();

    const drained = buildWorker({ writesEnabled: true, drained: true });
    expect(await drained.service.claim(lease().operationId)).toEqual({
      ok: false,
      refusal: 'HOST_DRAIN',
    });
    expect(await drained.service.recheckDispatch(lease())).toEqual({
      ok: false,
      refusal: 'HOST_DRAIN',
    });
    expect(drained.execute).not.toHaveBeenCalled();
    expect(drained.transaction).not.toHaveBeenCalled();
    expect(
      await drained.service.verifyEffectBoundary(
        lease({ state: 'RUNNING' }),
        {
          operationId: lease().operationId,
          serverId: lease().serverId,
          state: 'PUBLISH_INTENT',
          catalogSha256: 'c'.repeat(64),
          inventoryRevision: 'd'.repeat(64),
          checkedAtMs: Date.now(),
          checkedAtMonotonicMs: performance.now(),
          attempts: lease().attempts,
          incarnation: lease().incarnation,
          receiptSha256: null,
        },
        { catalogSha256: 'c'.repeat(64), inventoryRevision: 'd'.repeat(64) },
      ),
    ).toEqual({ ok: false, refusal: 'HOST_DRAIN' });
    expect(drained.execute).not.toHaveBeenCalled();
    // Settlement is allowed while drained (existing work settles): the refusal
    // maps to HOST_DRAIN and the settlement transaction runs.
    expect(await drained.service.settlePreEffectRefusal(lease())).toEqual({
      refusal: 'HOST_DRAIN',
      settled: false,
      state: null,
      reason: null,
    });
    expect(drained.transaction).toHaveBeenCalledTimes(1);
  });

  it('refuses an advance to STAGED when the target RCON/console reservation is busy', async () => {
    const operationId = lease().operationId;
    const serverId = lease().serverId;
    const worker = buildWorker({
      writesEnabled: true,
      admissionError: new RconTargetBusyError(),
      results: [
        [],
        [],
        [],
        [],
        [
          operationRow({
            id: operationId,
            serverId,
            attempts: 1,
            incarnation: lease().incarnation,
            live: true,
          }),
        ],
      ],
    });
    expect(await worker.service.advance(lease(), 'STAGED')).toEqual({
      ok: false,
      refusal: 'TARGET_BUSY',
    });
    expect(worker.auditRecord).not.toHaveBeenCalled();
  });

  it('refuses terminal leases, invalid reasons and malformed operation ids before SQL', async () => {
    const worker = buildWorker({ writesEnabled: true });
    // SAFETY: the test intentionally passes a reason outside the bounded union.
    const invalidReason = 'NOT_A_REASON' as ExtensionOperationReason;
    expect(await worker.service.advance(lease({ state: 'FAILED' }), 'STAGED')).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    expect(await worker.service.advance(lease({ operationId: 'not-a-uuid' }), 'STAGED')).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(await worker.service.failPreEffect(lease(), invalidReason)).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    expect(
      await worker.service.failPreEffect(lease({ state: 'RUNNING' }), 'CATALOG_STALE'),
    ).toEqual({ ok: false, refusal: 'INVALID_TRANSITION' });
    expect(await worker.service.claim('not-a-uuid')).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(await worker.service.recheckDispatch(lease({ operationId: 'not-a-uuid' }))).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(worker.execute).not.toHaveBeenCalled();
    expect(worker.transaction).not.toHaveBeenCalled();
  });

  it('refuses a claim when the strict CAS returns no row and when attempts are exhausted', async () => {
    const operationId = lease().operationId;
    const serverId = lease().serverId;
    const casLost = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [{ serverId }],
        [],
        [operationRow({ id: operationId, serverId })],
        [{ count: 0 }],
        [],
      ],
    });
    expect(await casLost.service.claim(operationId)).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(casLost.auditRecord).not.toHaveBeenCalled();

    const exhausted = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [{ serverId }],
        [],
        [operationRow({ id: operationId, serverId, attempts: EXTENSIONS_MAX_OPERATION_ATTEMPTS })],
      ],
    });
    expect(await exhausted.service.claim(operationId)).toEqual({
      ok: false,
      refusal: 'ATTEMPTS_EXHAUSTED',
    });

    const activeLease = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [{ serverId }],
        [],
        [
          operationRow({
            id: operationId,
            serverId,
            attempts: 1,
            incarnation: 'c'.repeat(64),
            live: true,
          }),
        ],
      ],
    });
    expect(await activeLease.service.claim(operationId)).toEqual({
      ok: false,
      refusal: 'LEASE_ACTIVE',
    });
  });

  it('claims a bounded attempt with a fresh incarnation and deterministic worker slot key', async () => {
    const operationId = lease().operationId;
    const serverId = lease().serverId;
    const claimed = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [{ serverId }],
        [],
        [operationRow({ id: operationId, serverId, state: 'ADMITTED', attempts: 1, live: false })],
        [{ count: 0 }],
        [{ attempts: 2, deadlineAt: '2026-12-27T13:00:00.000Z' }],
      ],
    });
    const result = await claimed.service.claim(operationId);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lease.operationId).toBe(operationId);
      expect(result.lease.state).toBe('ADMITTED');
      expect(result.lease.attempts).toBe(2);
      expect(result.lease.incarnation).toMatch(/^[0-9a-f]{64}$/u);
      expect(result.lease.expiresAt).toBe('2026-12-27T13:00:00.000Z');
    }
    expect(claimed.execute).toHaveBeenCalledTimes(8);
    expect(claimed.auditRecord).not.toHaveBeenCalled();
    expect(extensionWorkerSlotKey('install-1')).toMatch(/^[0-9a-f]{64}$/u);
    expect(extensionWorkerSlotKey('install-1')).toBe(extensionWorkerSlotKey('install-1'));
    expect(extensionWorkerSlotKey('install-1')).not.toBe(extensionWorkerSlotKey('install-2'));
  });

  it('refuses to resume a STAGED operation: only ADMITTED is resumable', async () => {
    const operationId = lease().operationId;
    const serverId = lease().serverId;
    const staged = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [{ serverId }],
        [],
        [operationRow({ id: operationId, serverId, state: 'STAGED', attempts: 1, live: false })],
      ],
    });
    expect(await staged.service.claim(operationId)).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(staged.execute).toHaveBeenCalledTimes(6);
    expect(staged.auditRecord).not.toHaveBeenCalled();
    // A terminal lease still refuses advance; the lease that staged an
    // operation, however, moves it forward (advance is not a claim).
    expect(await staged.service.advance(lease({ state: 'FAILED' }), 'STAGED')).toEqual({
      ok: false,
      refusal: 'INVALID_TRANSITION',
    });
    const stagedLease = lease({ state: 'STAGED' });
    const advancing = buildWorker({
      writesEnabled: true,
      results: [
        [],
        [],
        [],
        [],
        [
          operationRow({
            id: operationId,
            serverId,
            state: 'STAGED',
            attempts: 1,
            incarnation: stagedLease.incarnation,
            live: true,
            targetContainerId: 'f'.repeat(64),
          }),
        ],
        [{ status: 'STOPPED', containerId: 'f'.repeat(64) }],
        [{ enrollmentId: '00000000-0000-4000-8000-000000000003', recoveryHold: false }],
        [{ revision: '1' }],
        [],
        [],
        [],
        [{ state: 'PUBLISH_INTENT' }],
      ],
    });
    expect(await advancing.service.advance(stagedLease, 'PUBLISH_INTENT')).toEqual({
      ok: true,
      operationId,
      from: 'STAGED',
      to: 'PUBLISH_INTENT',
      attempts: 1,
      nextLease: { ...stagedLease, state: 'PUBLISH_INTENT' },
    });
    expect(advancing.auditRecord).toHaveBeenCalledTimes(1);
    expect(advancing.eventEmit).toHaveBeenCalledTimes(1);
    expect(advancing.execute).toHaveBeenCalledTimes(12);
  });

  it('refuses the effect-boundary gate before any SQL on flags, lease or stale dispatch evidence', async () => {
    const runningLease = lease({ state: 'RUNNING' });
    const dispatch = {
      operationId: runningLease.operationId,
      serverId: runningLease.serverId,
      state: 'PUBLISH_INTENT' as const,
      catalogSha256: 'c'.repeat(64),
      inventoryRevision: 'd'.repeat(64),
      checkedAtMs: Date.now(),
      checkedAtMonotonicMs: performance.now(),
      attempts: runningLease.attempts,
      incarnation: runningLease.incarnation,
      receiptSha256: null,
    };
    const expected = { catalogSha256: 'c'.repeat(64), inventoryRevision: 'd'.repeat(64) };

    const writesOff = buildWorker({ writesEnabled: false });
    expect(await writesOff.service.verifyEffectBoundary(runningLease, dispatch, expected)).toEqual({
      ok: false,
      refusal: 'WRITES_DISABLED',
    });
    expect(writesOff.execute).not.toHaveBeenCalled();

    const worker = buildWorker({ writesEnabled: true });
    // Not the post-RUNNING lease: the boundary gate only guards the effect.
    expect(
      await worker.service.verifyEffectBoundary(
        lease({ state: 'PUBLISH_INTENT' }),
        dispatch,
        expected,
      ),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    // A dispatch record for another attempt cannot authorize the boundary.
    expect(
      await worker.service.verifyEffectBoundary(
        runningLease,
        { ...dispatch, attempts: 2 },
        expected,
      ),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(
      await worker.service.verifyEffectBoundary(
        runningLease,
        { ...dispatch, incarnation: 'b'.repeat(64) },
        expected,
      ),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    // Delayed dispatch: evidence older than the 250 ms window refuses closed.
    expect(
      await worker.service.verifyEffectBoundary(
        runningLease,
        {
          ...dispatch,
          checkedAtMs: Date.now() - 251,
          checkedAtMonotonicMs: performance.now() - 251,
        },
        expected,
      ),
    ).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    // A monotonic clock step beyond the window refuses even if the wall clock
    // is fresh; the monotonic clock is authoritative for the window.
    expect(
      await worker.service.verifyEffectBoundary(
        runningLease,
        { ...dispatch, checkedAtMonotonicMs: performance.now() - 251 },
        expected,
      ),
    ).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    expect(worker.execute).not.toHaveBeenCalled();
    expect(worker.transaction).not.toHaveBeenCalled();
  });

  it('refuses the effect-capable RUNNING transition without fresh dispatch authorization', async () => {
    const baseLease = lease({ state: 'PUBLISH_INTENT' });
    const worker = buildWorker({ writesEnabled: true });
    expect(await worker.service.advance(baseLease, 'RUNNING')).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(worker.transaction).not.toHaveBeenCalled();

    const evidence = {
      operationId: baseLease.operationId,
      serverId: baseLease.serverId,
      state: baseLease.state,
      catalogSha256: 'c'.repeat(64),
      inventoryRevision: 'd'.repeat(64),
      checkedAtMs: Date.now(),
      checkedAtMonotonicMs: performance.now(),
      attempts: baseLease.attempts,
      incarnation: baseLease.incarnation,
      receiptSha256: null,
    };
    // Stale evidence (older than the 250 ms window) refuses at the boundary.
    expect(
      await worker.service.advance(baseLease, 'RUNNING', {
        ...evidence,
        checkedAtMs: Date.now() - 251,
        checkedAtMonotonicMs: performance.now() - 251,
      }),
    ).toEqual({ ok: false, refusal: 'CATALOG_STALE' });
    // Evidence for another attempt/incarnation/operation is stale ownership.
    expect(
      await worker.service.advance(baseLease, 'RUNNING', { ...evidence, attempts: 2 }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(
      await worker.service.advance(baseLease, 'RUNNING', {
        ...evidence,
        incarnation: 'b'.repeat(64),
      }),
    ).toEqual({ ok: false, refusal: 'OPERATION_STALE' });
    expect(await worker.service.advance(baseLease, 'RUNNING', evidence)).toEqual({
      ok: false,
      refusal: 'OPERATION_STALE',
    });
    expect(worker.transaction).toHaveBeenCalledTimes(1);
    expect(worker.auditRecord).not.toHaveBeenCalled();
    expect(worker.eventEmit).not.toHaveBeenCalled();
  });
});
