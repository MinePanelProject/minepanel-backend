/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import crypto from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ConsoleSessionInvalidError } from 'src/realtime/realtime.errors';
import { type ExtensionsBootSnapshot } from './extensions.config';
import { extensionProfileUnsupported } from './extensions.errors';
import { hashExtensionOperationIntent } from './extensions-operation-state';
import {
  parseExtensionOperationBody,
  parseExtensionOperationHeaders,
  parseExtensionOperationRequest,
} from './extensions-operations.input';
import {
  ExtensionsOperationsService,
  extensionWorkerSlotKey,
} from './extensions-operations.service';

const uuid = (): string => crypto.randomUUID();
const sha = (hex: string): string => crypto.createHash('sha256').update(hex).digest('hex');

const boot = (writesEnabled: boolean): ExtensionsBootSnapshot => ({
  enabled: true,
  writesRequested: writesEnabled,
  writesEnabled,
  controlDir: '/run/minepanel/extensions-v1',
  warnings: [],
});

const requestFor = (overrides: Partial<Record<string, string>> = {}) => {
  const serverId = overrides.serverId ?? uuid();
  const idempotencyKey = overrides.idempotencyKey ?? uuid();
  const inventoryRevision = overrides.inventoryRevision ?? sha(uuid());
  const packageId = overrides.packageId ?? uuid();
  const releaseId = overrides.releaseId ?? uuid();
  return {
    serverId,
    userId: overrides.userId ?? uuid(),
    request: {
      idempotencyKey,
      inventoryRevision,
      action: 'install' as const,
      packageId,
      releaseId,
      confirm: true as const,
    },
  };
};

const intentHashFor = (input: ReturnType<typeof requestFor>): string => {
  const hash = hashExtensionOperationIntent({
    serverId: input.serverId,
    actorId: input.userId,
    idempotencyKey: input.request.idempotencyKey,
    action: input.request.action,
    packageId: input.request.packageId,
    releaseId: input.request.releaseId,
    confirm: true,
    inventoryRevision: input.request.inventoryRevision,
  });
  if (hash === null) throw new Error('test intent hash invalid');
  return hash;
};

interface ServiceDoubles {
  readonly service: ExtensionsOperationsService;
  readonly authorize: jest.Mock;
  readonly resolveContext: jest.Mock;
  readonly execute: jest.Mock;
  readonly transaction: jest.Mock;
  readonly refreshVerify: jest.Mock;
  readonly auditRecord: jest.Mock;
  readonly eventEmit: jest.Mock;
  readonly storageProbeCheck: jest.Mock;
}

const buildService = (
  writesEnabled: boolean,
  replayRows: unknown[] = [],
  d8Double?: { verifyTransitionBackup: jest.Mock },
  probeCheck?: jest.Mock,
): ServiceDoubles => {
  const authorize = jest.fn();
  const resolveContext = jest.fn();
  const execute = jest.fn().mockResolvedValue(replayRows);
  const transaction = jest.fn();
  const refreshVerify = jest.fn().mockResolvedValue({
    refreshRowId: '11111111-1111-4111-8111-111111111111',
    refreshExp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  const auditRecord = jest.fn();
  const eventEmit = jest.fn();
  const assertTargetIdleInTx = jest.fn();
  const storageProbeCheck =
    probeCheck ??
    jest.fn().mockResolvedValue({
      ok: true,
      counters: {
        hostFreeBytes: 2 * 1024 * 1024 * 1024,
        hostFreeInodes: 4_096,
        projectUsedBytes: 1_024,
        projectUsedInodes: 4,
      },
      loaderEntries: 0,
    });
  const extensionsDouble = {
    authorizeAdminCaller: authorize,
    resolveMutationContext: resolveContext,
  };
  // SAFETY: the test double implements the exact two methods the service calls.
  const extensions = extensionsDouble as never;
  const dbDouble = { execute, transaction };
  // SAFETY: the test double implements the exact Drizzle methods the service calls.
  const db = dbDouble as never;
  const auditDouble = { record: auditRecord };
  // SAFETY: the test double implements AuditService.record for this unit test.
  const audit = auditDouble as never;
  const eventsDouble = { emit: eventEmit };
  // SAFETY: the test double implements SystemEventsService.emit for this unit test.
  const events = eventsDouble as never;
  const refreshDouble = { verify: refreshVerify };
  // SAFETY: the test double implements RefreshSessionVerifier.verify for this unit test.
  const refresh = refreshDouble as never;
  const admissionDouble = { assertTargetIdleInTx };
  // SAFETY: the test double implements RconAdmissionService.assertTargetIdleInTx.
  const admission = admissionDouble as never;
  const probeDouble = { check: storageProbeCheck };
  // SAFETY: the test double implements ExtensionsStorageProbeService.check.
  const probe = probeDouble as never;
  const service = new ExtensionsOperationsService(
    db,
    new ConfigService({}),
    extensions,
    audit,
    events,
    refresh,
    admission,
    boot(writesEnabled),
    undefined,
    d8Double as never,
    probe,
  );
  return {
    service,
    authorize,
    resolveContext,
    execute,
    transaction,
    refreshVerify,
    auditRecord,
    eventEmit,
    storageProbeCheck,
  };
};

describe('Gate B operations request parsing and canonical hash', () => {
  it('parses canonical headers and exact per-action bodies', () => {
    const id = uuid();
    const revision = sha(id);
    expect(
      parseExtensionOperationHeaders({
        'idempotency-key': id,
        'if-match': `"${revision}"`,
      }),
    ).toEqual({ idempotencyKey: id, inventoryRevision: revision });
    expect(
      parseExtensionOperationHeaders({
        'idempotency-key': [id, id],
        'if-match': `"${revision}"`,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationHeaders({
        'idempotency-key': id,
        'if-match': `W/"${revision}"`,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationHeaders({ 'idempotency-key': id, 'if-match': `"${revision}", "x"` }),
    ).toBeNull();
    expect(
      parseExtensionOperationHeaders({
        'idempotency-key': `${id},${id}`,
        'if-match': `"${revision}"`,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationHeaders({
        'idempotency-key': id.toUpperCase(),
        'if-match': `"${revision}"`,
      }),
    ).toBeNull();
    expect(parseExtensionOperationHeaders({ 'if-match': `"${revision}"` })).toBeNull();

    const packageId = uuid();
    const releaseId = uuid();
    const backupId = uuid();
    expect(
      parseExtensionOperationBody({
        action: 'install',
        packageId,
        releaseId,
        confirm: true,
      }),
    ).toEqual({ action: 'install', packageId, releaseId, confirm: true });
    expect(
      parseExtensionOperationBody({
        action: 'enable',
        packageId,
        confirm: true,
      }),
    ).toEqual({ action: 'enable', packageId, confirm: true });
    expect(
      parseExtensionOperationBody({
        action: 'rollback',
        packageId,
        releaseId,
        backupId,
        confirm: true,
      }),
    ).toEqual({ action: 'rollback', packageId, releaseId, backupId, confirm: true });
    expect(
      parseExtensionOperationBody({ action: 'install', packageId, releaseId, confirm: false }),
    ).toBeNull();
    expect(
      parseExtensionOperationBody({
        action: 'install',
        packageId,
        releaseId,
        confirm: true,
        backupId,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationBody({
        action: 'enable',
        packageId,
        releaseId,
        confirm: true,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationBody({
        action: 'update',
        packageId,
        releaseId,
        confirm: true,
      }),
    ).toBeNull();
    expect(
      parseExtensionOperationBody({
        action: 'remove',
        packageId,
        backupId,
        confirm: true,
      }),
    ).toEqual({ action: 'remove', packageId, backupId, confirm: true });
    expect(
      parseExtensionOperationRequest(
        { 'idempotency-key': id, 'if-match': `"${revision}"` },
        { action: 'enable', packageId, confirm: true },
      ),
    ).toEqual({
      idempotencyKey: id,
      inventoryRevision: revision,
      action: 'enable',
      packageId,
      confirm: true,
    });
  });

  it('keeps canonical hashes distinct for changed input and includes rollback fields', () => {
    const base = requestFor();
    const hash = intentHashFor(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(intentHashFor({ ...base, request: { ...base.request } })).toBe(hash);
    expect(
      intentHashFor({
        ...base,
        request: { ...base.request, inventoryRevision: sha(uuid()) },
      }),
    ).not.toBe(hash);
    expect(
      intentHashFor({
        ...base,
        request: { ...base.request, packageId: uuid() },
      }),
    ).not.toBe(hash);
    const rollback = {
      ...base,
      request: {
        ...base.request,
        action: 'rollback' as const,
        releaseId: uuid(),
        backupId: uuid(),
      },
    };
    expect(
      hashExtensionOperationIntent({
        serverId: rollback.serverId,
        actorId: rollback.userId,
        idempotencyKey: rollback.request.idempotencyKey,
        action: rollback.request.action,
        packageId: rollback.request.packageId,
        releaseId: rollback.request.releaseId,
        backupId: rollback.request.backupId,
        confirm: true,
        inventoryRevision: rollback.request.inventoryRevision,
      }),
    ).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe('Gate B operation admission ordering', () => {
  it('returns authorized exact replay 200 before mutable context and proof checks', async () => {
    const input = requestFor();
    const hash = intentHashFor(input);
    const doubles = buildService(true, [{ id: uuid(), intentHash: hash, state: 'ADMITTED' }]);
    doubles.authorize.mockResolvedValue({
      provider: 'PAPER',
      version: '1.21.1',
      status: 'STOPPED',
      containerId: 'a'.repeat(64),
    });
    const result = await doubles.service.admit({
      serverId: input.serverId,
      userId: input.userId,
      request: input.request,
      refreshToken: 'refresh',
      accessTokenExpiresAtMs: Date.now() + 600_000,
      requestId: 'unit-request-id',
    });
    expect(result.statusCode).toBe(200);
    expect(doubles.authorize).toHaveBeenCalledTimes(1);
    expect(doubles.refreshVerify).toHaveBeenCalledTimes(1);
    expect(doubles.resolveContext).not.toHaveBeenCalled();
    expect(doubles.transaction).not.toHaveBeenCalled();
    expect(doubles.auditRecord).not.toHaveBeenCalled();
  });

  it('rejects same-key changed input 409 before mutable checks', async () => {
    const input = requestFor();
    const doubles = buildService(true, [
      { id: uuid(), intentHash: sha('other-intent'), state: 'ADMITTED' },
    ]);
    doubles.authorize.mockResolvedValue({
      provider: 'PAPER',
      version: '1.21.1',
      status: 'STOPPED',
      containerId: 'a'.repeat(64),
    });
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: 'refresh',
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ExtensionIdempotencyConflict' });
    expect(doubles.resolveContext).not.toHaveBeenCalled();
    expect(doubles.transaction).not.toHaveBeenCalled();
  });

  it('orders authorization before refresh and rejects hidden targets before replay', async () => {
    const input = requestFor();
    const doubles = buildService(true);
    doubles.authorize.mockRejectedValue(
      Object.assign(new Error('not found'), { statusCode: 404, code: 'NOT_FOUND' }),
    );
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: 'refresh',
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(doubles.refreshVerify).not.toHaveBeenCalled();
    expect(doubles.execute).not.toHaveBeenCalled();
    expect(doubles.transaction).not.toHaveBeenCalled();
  });

  it('requires the live refresh session before replay lookup', async () => {
    const input = requestFor();
    const doubles = buildService(true);
    doubles.authorize.mockResolvedValue({
      provider: 'PAPER',
      version: '1.21.1',
      status: 'STOPPED',
      containerId: 'a'.repeat(64),
    });
    doubles.refreshVerify.mockRejectedValue(new ConsoleSessionInvalidError());
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: undefined,
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'UNAUTHORIZED' });
    expect(doubles.execute).not.toHaveBeenCalled();
    expect(doubles.resolveContext).not.toHaveBeenCalled();
  });

  it('rejects stale inventory revision 412 and unsupported profiles 409 before admission tx', async () => {
    const input = requestFor();
    const doubles = buildService(true);
    doubles.authorize.mockResolvedValue({
      provider: 'PAPER',
      version: '1.21.1',
      status: 'STOPPED',
      containerId: 'a'.repeat(64),
    });
    doubles.resolveContext.mockResolvedValue({
      provider: 'paper',
      profile: {},
      enrollmentId: uuid(),
      bindingGeneration: 'gen-1',
      setRevision: sha('set'),
      inventoryRevision: sha('current'),
      catalogSha256: sha('catalog'),
      catalogReleases: [],
      items: [],
      hostRecord: {},
      targetContainerId: 'a'.repeat(64),
      installationId: 'installation',
    });
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: 'refresh',
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 412, code: 'ExtensionRevisionStale' });
    expect(doubles.transaction).not.toHaveBeenCalled();

    doubles.resolveContext.mockRejectedValue(extensionProfileUnsupported());
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: 'refresh',
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ExtensionProfileUnsupported' });
    expect(doubles.transaction).not.toHaveBeenCalled();
  });

  it('fails closed when the write flag is off and derives the deterministic worker slot', async () => {
    const input = requestFor();
    const doubles = buildService(false);
    await expect(
      doubles.service.admit({
        serverId: input.serverId,
        userId: input.userId,
        request: input.request,
        refreshToken: 'refresh',
        accessTokenExpiresAtMs: Date.now() + 600_000,
        requestId: 'unit-request-id',
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(doubles.authorize).not.toHaveBeenCalled();
    expect(extensionWorkerSlotKey('install-1')).toMatch(/^[0-9a-f]{64}$/u);
    expect(extensionWorkerSlotKey('install-1')).toBe(extensionWorkerSlotKey('install-1'));
    expect(extensionWorkerSlotKey('install-1')).not.toBe(extensionWorkerSlotKey('install-2'));
  });

  it('refuses admission before any write when the storage probe fails the floor/quota or cannot measure', async () => {
    const serverId = uuid();
    const packageId = uuid();
    const releaseId = uuid();
    const profile = {
      provider: 'paper' as const,
      minecraftVersion: '1.21.1',
      loaderVersion: 'paper-133',
      jvmVersion: 'jdk-25.0.4+7',
      image:
        'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      platform: 'linux/arm64',
    };
    const inventoryRevision = sha('current');
    const context = {
      provider: 'paper' as const,
      profile,
      enrollmentId: uuid(),
      bindingGeneration: 'gen-1',
      setRevision: sha('set'),
      inventoryRevision,
      catalogSha256: sha('catalog'),
      catalogReleases: [
        {
          releaseId,
          packageId,
          serverIds: [serverId],
          loaderIds: ['fixture-plugin'],
          profile,
          version: '1.0.0',
          bytes: 1024,
          sha256: sha('release-bytes'),
          requires: [],
          conflicts: [],
          provenance: 'operator-vetted',
          license: 'MIT',
        },
      ],
      items: [],
      hostRecord: {},
      targetContainerId: 'a'.repeat(64),
      installationId: 'install-1',
    };
    const admitInput = {
      serverId,
      userId: uuid(),
      request: {
        idempotencyKey: uuid(),
        inventoryRevision,
        action: 'install' as const,
        packageId,
        releaseId,
        confirm: true as const,
      },
      refreshToken: 'refresh',
      accessTokenExpiresAtMs: Date.now() + 600_000,
      requestId: 'unit-request-id',
    };
    const refusing = async (reason: string) => {
      const doubles = buildService(
        true,
        [],
        undefined,
        jest.fn().mockResolvedValue({ ok: false, reason }),
      );
      doubles.authorize.mockResolvedValue({
        provider: 'PAPER',
        version: '1.21.1',
        status: 'STOPPED',
        containerId: 'a'.repeat(64),
      });
      doubles.resolveContext.mockResolvedValue(context);
      return doubles;
    };

    const quota = await refusing('INSUFFICIENT_RESOURCES');
    await expect(quota.service.admit(admitInput)).rejects.toMatchObject({
      statusCode: 422,
      code: 'InsufficientResources',
    });
    expect(quota.transaction).not.toHaveBeenCalled();
    expect(quota.storageProbeCheck).toHaveBeenCalledWith(
      expect.objectContaining({ serverId, provider: 'paper' }),
    );

    const unmeasurable = await refusing('PROBE_UNAVAILABLE');
    await expect(unmeasurable.service.admit(admitInput)).rejects.toMatchObject({
      statusCode: 503,
      code: 'ExtensionUnavailable',
    });
    expect(unmeasurable.transaction).not.toHaveBeenCalled();

    const writesOff = await refusing('WRITES_DISABLED');
    await expect(writesOff.service.admit(admitInput)).rejects.toMatchObject({
      statusCode: 503,
      code: 'ExtensionUnavailable',
    });
    expect(writesOff.transaction).not.toHaveBeenCalled();
  });

  it('gates update/remove/rollback admission on the verified backup receipt and fails closed', async () => {
    const serverId = uuid();
    const enrollmentId = uuid();
    const packageId = uuid();
    const previousReleaseId = uuid();
    const nextReleaseId = uuid();
    const backupId = uuid();
    const containerId = 'a'.repeat(64);
    const inventoryRevision = sha(uuid());
    const catalogSha = sha(uuid());
    const setRevision = sha(uuid());
    const profile = {
      provider: 'paper' as const,
      minecraftVersion: '1.21.1',
      loaderVersion: 'paper-133',
      jvmVersion: 'jdk-25.0.4+7',
      image:
        'itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4',
      platform: 'linux/arm64',
    };
    const context = {
      provider: 'paper' as const,
      profile,
      enrollmentId,
      bindingGeneration: 'gen-1',
      setRevision,
      inventoryRevision,
      catalogSha256: catalogSha,
      catalogReleases: [
        {
          releaseId: nextReleaseId,
          packageId,
          serverIds: [serverId],
          loaderIds: ['fixture-plugin'],
          profile,
          version: '1.1.0',
          bytes: 1024,
          sha256: sha('next'),
          requires: [],
          conflicts: [],
          provenance: 'operator-vetted',
          license: 'MIT',
        },
      ],
      items: [
        {
          packageId,
          releaseId: previousReleaseId,
          state: 'disabled' as const,
          digest: sha('prev'),
          sizeBytes: 1024,
          predecessorReleaseId: null,
          predecessorEnabled: null,
          predecessorBackupId: null,
          predecessorReceiptSha256: null,
          protectedUntilBoot: false,
        },
      ],
      hostRecord: {
        version: 1 as const,
        installationId: 'install-1',
        serverId,
        enrollmentId,
        state: 'active' as const,
        recoveryHold: false,
        bindingGeneration: 'gen-1',
        attestedAt: '2026-12-27T12:00:00.000Z',
        profile,
        containerId,
        dataBind: { device: '1', inode: '2' },
        loaderBind: { device: '1', inode: '3' },
      },
      targetContainerId: containerId,
      installationId: 'install-1',
    };

    for (const refusal of ['BACKUP_REQUIRED', 'CHECKPOINT_REQUIRED', 'PREDECESSOR_PROTECTED']) {
      const doubles = buildService(true, [], {
        verifyTransitionBackup: jest.fn().mockResolvedValue({ ok: false, refusal }),
      });
      doubles.authorize.mockResolvedValue({
        provider: 'PAPER',
        version: '1.21.1',
        status: 'STOPPED',
        containerId,
      });
      doubles.resolveContext.mockResolvedValue(context);
      await expect(
        doubles.service.admit({
          serverId,
          userId: uuid(),
          request: {
            idempotencyKey: uuid(),
            inventoryRevision,
            action: 'update',
            packageId,
            releaseId: nextReleaseId,
            backupId,
            confirm: true,
          },
          refreshToken: 'refresh',
          accessTokenExpiresAtMs: Date.now() + 600_000,
          requestId: 'unit-request-id',
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'ExtensionBackupRequired' });
      expect(doubles.transaction).not.toHaveBeenCalled();
    }

    // A verified receipt lets the update admission proceed through the tx.
    const receiptSha = sha('d8-receipt');
    const verify = jest.fn().mockResolvedValue({
      ok: true,
      receipt: { version: 1, operationId: 'seeded-by-service' },
      receiptSha256: receiptSha,
      binding: {
        operationId: uuid(),
        backupId,
        packageId,
        slotReleaseId: previousReleaseId,
        checkpointReleaseId: previousReleaseId,
        checkpointDigest: sha('prev'),
        checkpointBytes: 1024,
        protectedUntilBoot: false,
        predecessorReceiptSha256: null,
        setRevision,
      },
      checkedAtMs: Date.now(),
    });
    const doubles = buildService(true, [], { verifyTransitionBackup: verify });
    doubles.authorize.mockResolvedValue({
      provider: 'PAPER',
      version: '1.21.1',
      status: 'STOPPED',
      containerId,
    });
    doubles.resolveContext.mockResolvedValue(context);
    const txResults: unknown[] = [
      [], // SET LOCAL lock_timeout
      [], // SET LOCAL statement_timeout
      [], // pg_advisory_xact_lock
      [], // server row lock
      [], // raced idempotency check
      [{ status: 'STOPPED', containerId }], // server row
      [{ enrollmentId, recoveryHold: false }], // enrollment
      [{ revision: setRevision, verifiedBootGeneration: null }], // set row
      [
        {
          releaseId: previousReleaseId,
          protectedUntilBoot: false,
          predecessorReleaseId: null,
          predecessorBackupId: null,
          predecessorReceiptSha256: null,
        },
      ], // slot row binding recheck
      [], // hasActiveBackup
      [], // hasActiveRestore
      [], // hasActiveFileOperation
      [], // hasActiveExtensionOperation
      [], // active actor
      [{ count: 0 }], // active lane
      [{ count: 0, retryAfter: 86400 }], // daily cap
      [{ count: 1 }], // enrolled count
      [], // insert
    ];
    const txExecute = jest.fn(async () => (txResults.length > 0 ? txResults.shift() : []));
    doubles.transaction.mockImplementation(
      async (callback: (tx: { execute: jest.Mock }) => Promise<object>) =>
        callback({ execute: txExecute }),
    );
    const result = await doubles.service.admit({
      serverId,
      userId: uuid(),
      request: {
        idempotencyKey: uuid(),
        inventoryRevision,
        action: 'update',
        packageId,
        releaseId: nextReleaseId,
        backupId,
        confirm: true,
      },
      refreshToken: 'refresh',
      accessTokenExpiresAtMs: Date.now() + 600_000,
      requestId: 'unit-request-id',
    });
    expect(result.statusCode).toBe(202);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId,
        enrollmentId,
        packageId,
        backupId,
        action: 'update',
        releaseId: nextReleaseId,
      }),
    );
    expect(doubles.transaction).toHaveBeenCalledTimes(1);
  });
});
