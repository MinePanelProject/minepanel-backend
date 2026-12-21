import { readFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { serverRestores } from 'src/db/schema';
import { isRestoreStopEligible } from 'src/servers/servers.service';
import {
  RestoreAuthorizationLostError,
  RestoreOrientationUnknownError,
  RestoreStateUnavailableError,
  RestoreWorkerExitError,
} from './backup.errors';
import type { FilesystemConfig } from './filesystem-config';
import {
  RestoreExecutionService,
  restoreAgentStageBind,
  restoreWorkerStageBind,
  sameStartTime,
  verifyHostBootProof,
} from './restore-execution.service';

type RestoreRow = typeof serverRestores.$inferSelect;

type Internals = {
  run(restoreId: string, config: FilesystemConfig): Promise<void>;
  approveStart(restoreId: string, actorId: string): Promise<{ status: string }>;
  classifyFailure(
    restoreId: string,
    phase: RestoreRow['phase'],
    config: FilesystemConfig,
    error: Error,
  ): Promise<void>;
  load(restoreId: string): Promise<RestoreRow>;
  updatePhase: jest.Mock;
  runWorker: jest.Mock;
  runAgent: jest.Mock;
  startAndFinish: jest.Mock;
  rollback: (restoreId: string, actorId: string) => Promise<{ status: string }>;
  assertExecutionAllowed: jest.Mock;
  waitForStartAuthority(containerId: string): Promise<{ startedAt: string; pid: number }>;
  applyStartupAbort(row: RestoreRow, to: 'FAILED' | 'NEEDS_ROLLBACK' | 'AMBIGUOUS'): Promise<void>;
};

// SAFETY: this fixture supplies every serverRestores field the private run()
// path reads; production rows are produced by drizzle from that table.
const row = {
  id: '22222222-2222-4222-8222-222222222222',
  serverId: '11111111-1111-4111-8111-111111111111',
  backupId: '33333333-3333-4333-8333-333333333333',
  actorId: '44444444-4444-4444-8444-444444444444',
  status: 'PENDING',
  phase: 'ADMITTED',
  attempts: 1,
  capturedContainerId: 'container',
} as RestoreRow;

// SAFETY: this fixture provides only the FilesystemConfig fields read by the
// private run()/approveStart() paths under test; optional fields stay undefined.
const testConfig = {
  enabled: true,
  restoreEnabled: true,
  workerImage: 'helper@sha256:abc',
  backupPathHost: '/backups',
  restoreStagePathHost: '/stage',
  dataPathHost: '/data',
  hostProofDir: '/proof',
  deploymentId: 'e2e',
  bootId: 'boot',
} as FilesystemConfig;

const configService = new ConfigService({
  SERVER_FILESYSTEM_ENABLED: 'true',
  SERVER_FILESYSTEM_RESTORE_ENABLED: 'true',
  FS_RESTORE_WORKER_IMAGE: 'helper@sha256:abc',
  FS_BACKUP_PATH_HOST: '/backups',
  FS_RESTORE_STAGE_PATH_HOST: '/stage',
  MC_DATA_PATH_HOST: '/data',
  FS_RESTORE_HOST_PROOF_DIR: '/proof',
  FS_DEPLOYMENT_ID: 'e2e',
  FS_BOOT_ID: 'boot',
});

const makeService = () => {
  const service = new RestoreExecutionService(
    undefined!,
    configService,
    undefined!,
    undefined!,
    undefined!,
    undefined!,
  );
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- test-only runtime view of private methods
  const internals = service as unknown as Internals;
  return { service, internals };
};

describe('restore stage binds', () => {
  it('binds exactly the per-restore slot, never the stage root', () => {
    expect(restoreWorkerStageBind('/stage', 'server', 'restore')).toBe(
      '/stage/server/restore:/restore-stage/server/restore:rw',
    );
    expect(restoreAgentStageBind('/stage', 'server', 'restore')).toBe(
      '/stage/server/restore:/stage:ro',
    );
    expect(restoreWorkerStageBind('/stage', 'server', 'restore')).not.toContain('/stage:/');
    expect(restoreAgentStageBind('/stage', 'server', 'restore')).not.toContain('/stage:/');
  });
});

describe('restore start authority', () => {
  it('polls a zero/created inspect until a non-zero running StartedAt appears', async () => {
    const inspectRestoreContainer = jest
      .fn()
      .mockResolvedValueOnce({ startedAt: '', pid: 0, running: false, status: 'created' })
      .mockResolvedValueOnce({
        startedAt: '2026-12-21T16:49:41.053801108Z',
        pid: 593663,
        running: true,
        status: 'running',
      });
    const service = new RestoreExecutionService(
      undefined!,
      configService,
      // SAFETY: test double supplies the only Docker member waitForStartAuthority reads.
      { inspectRestoreContainer } as never,
      undefined!,
      undefined!,
      undefined!,
    );
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- test-only runtime view of private timer method
    const internals = service as unknown as Internals;
    await expect(internals.waitForStartAuthority('container')).resolves.toEqual({
      startedAt: '2026-12-21T16:49:41.053801108Z',
      pid: 593663,
    });
    expect(inspectRestoreContainer).toHaveBeenCalledTimes(2);
  });

  it('compares canonical nanoseconds and rejects stale or non-equal timestamps', () => {
    expect(sameStartTime('2026-12-21T16:49:41.053801108Z', '2026-12-21T16:49:41.053801108Z')).toBe(
      true,
    );
    expect(sameStartTime('2026-12-21T16:49:41.053801100Z', '2026-12-21T16:49:41.0538011Z')).toBe(
      true,
    );
    expect(sameStartTime('2026-12-21T16:49:41.053801100Z', '2026-12-21T16:49:41.053801200Z')).toBe(
      false,
    );
    expect(sameStartTime('2026-12-21T16:49:41.053801108Z', '2026-12-21T16:49:40.053801108Z')).toBe(
      false,
    );
    expect(sameStartTime('2026-12-21T16:49:41.053801108Z', '2026-12-21T16:49:41.053801109Z')).toBe(
      false,
    );
  });
});

describe('RestoreExecutionService failure classification', () => {
  it('persists typed codes for proof timeout, worker exit and unknown orientation', async () => {
    const { internals } = makeService();
    const update = jest.fn().mockResolvedValue(undefined);
    internals.load = jest.fn().mockResolvedValue({ ...row, status: 'RUNNING' });
    internals.updatePhase = update;
    await internals.classifyFailure(
      row.id,
      'START_INTENT',
      testConfig,
      new RestoreStateUnavailableError(),
    );
    expect(update.mock.calls.at(-1)?.[4]).toBe('RestoreStateUnavailableError');
    await internals.classifyFailure(
      row.id,
      'EXTRACTING',
      testConfig,
      new RestoreWorkerExitError(17, 'extract stderr tail'),
    );
    expect(update.mock.calls.at(-1)?.[4]).toBe('RESTORE_WORKER_EXIT_17');
    await internals.classifyFailure(
      row.id,
      'EXCHANGE_INTENT',
      testConfig,
      new RestoreOrientationUnknownError(),
    );
    expect(update.mock.calls.at(-1)?.[4]).toBe('RestoreOrientationUnknownError');
  });

  it('classifies a worker failure before exchange as terminal FAILED', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.assertExecutionAllowed = jest.fn().mockResolvedValue(undefined);
    internals.runWorker = jest.fn().mockRejectedValue(new Error('worker failed'));
    await internals.run(row.id, testConfig).catch(() => undefined);
    expect(classify).toHaveBeenCalledWith(row.id, 'EXTRACTING', testConfig, expect.any(Error));
  });

  it('classifies a prepare failure after staging as terminal FAILED', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.assertExecutionAllowed = jest.fn().mockResolvedValue(undefined);
    internals.runWorker = jest.fn().mockResolvedValue({ status: 'STAGED' });
    internals.runAgent = jest.fn().mockRejectedValue(new Error('prepare failed'));
    await internals.run(row.id, testConfig).catch(() => undefined);
    expect(classify).toHaveBeenCalledWith(row.id, 'STAGED', testConfig, expect.any(Error));
  });

  it('classifies an exchange failure as EXCHANGE_INTENT', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.assertExecutionAllowed = jest.fn().mockResolvedValue(undefined);
    internals.runWorker = jest.fn().mockResolvedValue({ status: 'STAGED' });
    internals.runAgent = jest
      .fn()
      .mockResolvedValueOnce({
        version: 1,
        verb: 'prepare',
        server_id: row.serverId,
        restore_id: row.id,
        attempt: 1,
        status: 'PREPARED',
        live_inode: 1,
        candidate_inode: 2,
        live_sentinel: '.minepanel-restore-sentinel-live',
        candidate_sentinel: '.minepanel-restore-sentinel-candidate',
      })
      .mockRejectedValueOnce(new Error('exchange failed'));
    await internals.run(row.id, testConfig).catch(() => undefined);
    expect(classify).toHaveBeenCalledWith(row.id, 'EXCHANGE_INTENT', testConfig, expect.any(Error));
  });

  it('keeps the lease by rethrowing after classification', async () => {
    const { internals } = makeService();
    internals.classifyFailure = jest.fn().mockResolvedValue(undefined);
    internals.load = jest.fn().mockResolvedValue({ ...row });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.assertExecutionAllowed = jest.fn().mockResolvedValue(undefined);
    internals.runWorker = jest.fn().mockRejectedValue(new Error('worker failed'));
    await expect(internals.run(row.id, testConfig)).rejects.toThrow('worker failed');
  });

  it('classifies boot and host-proof timeouts after start as NEEDS_ROLLBACK', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row, phase: 'SWAPPED', status: 'RUNNING' });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.startAndFinish = jest.fn().mockRejectedValue(new Error('boot timeout'));
    await internals.approveStart(row.id, row.actorId).catch(() => undefined);
    expect(classify).toHaveBeenCalledWith(
      row.id,
      'START_INTENT',
      expect.anything(),
      expect.any(Error),
    );
  });

  it('classifies an explicit start failure as NEEDS_ROLLBACK', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row, phase: 'SWAPPED', status: 'RUNNING' });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.startAndFinish = jest.fn().mockRejectedValue(new Error('start failed'));
    await internals.approveStart(row.id, row.actorId).catch(() => undefined);
    expect(classify).toHaveBeenCalledWith(
      row.id,
      'START_INTENT',
      expect.anything(),
      expect.any(Error),
    );
  });

  it('classifies direct phase/status pairs from the durable phase', async () => {
    const { internals } = makeService();
    internals.load = jest
      .fn()
      .mockResolvedValue({ ...row, phase: 'EXTRACTING', status: 'RUNNING' });
    internals.updatePhase = jest.fn().mockResolvedValue(row);
    await internals.classifyFailure(row.id, 'EXTRACTING', testConfig, new Error('worker'));
    expect(internals.updatePhase).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'EXTRACTING' }),
      'EXTRACTING',
      'FAILED',
      'FAILED',
      expect.any(String),
    );

    internals.load = jest
      .fn()
      .mockResolvedValue({ ...row, phase: 'START_INTENT', status: 'RUNNING' });
    await internals.classifyFailure(row.id, 'START_INTENT', testConfig, new Error('start'));
    expect(internals.updatePhase).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'START_INTENT' }),
      'START_INTENT',
      'NEEDS_ROLLBACK',
      'NEEDS_ROLLBACK',
      expect.any(String),
    );
  });

  it('classifies exchange orientation and unknown orientation explicitly', async () => {
    const { internals } = makeService();
    internals.load = jest
      .fn()
      .mockResolvedValue({ ...row, phase: 'EXCHANGE_INTENT', status: 'RUNNING' });
    internals.updatePhase = jest.fn().mockResolvedValue(row);
    const receipt = {
      version: 1,
      verb: 'inspect',
      server_id: row.serverId,
      restore_id: row.id,
      status: 'EXCHANGED',
      phase: 'EXCHANGED',
      attempt: 1,
      live_inode: 2,
      candidate_inode: 3,
      live_sentinel: '.minepanel-restore-sentinel-22222222-2222-4222-8222-222222222222',
      candidate_sentinel: '.minepanel-restore-sentinel-33333333-3333-4333-8333-333333333333',
    } as const;
    internals.runAgent = jest.fn().mockResolvedValue(receipt);
    await internals.classifyFailure(row.id, 'EXCHANGE_INTENT', testConfig, new Error('exchange'));
    expect(internals.updatePhase).toHaveBeenLastCalledWith(
      expect.anything(),
      'EXCHANGE_INTENT',
      'NEEDS_ROLLBACK',
      'NEEDS_ROLLBACK',
      expect.any(String),
    );

    internals.runAgent = jest.fn().mockRejectedValue(new Error('orientation unknown'));
    await internals.classifyFailure(row.id, 'EXCHANGE_INTENT', testConfig, new Error('exchange'));
    expect(internals.updatePhase).toHaveBeenLastCalledWith(
      expect.anything(),
      'EXCHANGE_INTENT',
      'AMBIGUOUS',
      'AMBIGUOUS',
      expect.any(String),
    );
  });

  it('leaves rollback retryable when the agent fails before the row changes', async () => {
    const { internals } = makeService();
    internals.load = jest.fn().mockResolvedValue({
      ...row,
      phase: 'SWAPPED',
      status: 'NEEDS_ROLLBACK',
      capturedContainerId: null,
    });
    internals.runAgent = jest.fn().mockRejectedValue(new Error('agent timeout'));
    internals.updatePhase = jest.fn();
    await expect(internals.rollback(row.id, row.actorId)).rejects.toThrow('agent timeout');
    expect(internals.updatePhase).not.toHaveBeenCalled();
  });

  it('reverts START_INTENT to SWAPPED when approve-start loses authorization before boot', async () => {
    const { internals } = makeService();
    internals.load = jest.fn().mockResolvedValue({
      ...row,
      phase: 'SWAPPED',
      status: 'RUNNING',
    });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.startAndFinish = jest.fn().mockRejectedValue(new RestoreAuthorizationLostError());
    const result = await internals.approveStart(row.id, row.actorId);
    expect(result.status).toBe('RUNNING');
    expect(internals.updatePhase).toHaveBeenLastCalledWith(
      expect.anything(),
      'START_INTENT',
      'SWAPPED',
      'RUNNING',
      null,
      expect.any(Number),
    );
  });

  it('accepts the direct restore stop status/phase recovery matrix', () => {
    for (const status of ['RUNNING', 'NEEDS_ROLLBACK', 'AMBIGUOUS']) {
      for (const phase of ['SWAPPED', 'NEEDS_ROLLBACK', 'AMBIGUOUS', 'START_INTENT', 'VERIFYING']) {
        expect(isRestoreStopEligible(status, phase)).toBe(true);
      }
    }
    expect(isRestoreStopEligible('FAILED', 'FAILED')).toBe(false);
    expect(isRestoreStopEligible('RUNNING', 'EXCHANGE_INTENT')).toBe(false);
    expect(isRestoreStopEligible('RUNNING', 'STATUS_MISMATCH')).toBe(false);
  });

  it('parses the committed Rust-generated host receipt strictly', () => {
    const proof = readFileSync('test/fixtures/host-boot-proof.json', 'utf8');
    const hostRow = { ...row, id: '33333333-3333-4333-8333-333333333333' };
    const hostConfig = { deploymentId: 'e2e', bootId: '665bd3f6-3b1c-4f93-a4ef-2f802b2dc3e8' };
    const nowMs = 1_797_776_929_000;
    expect(
      verifyHostBootProof(proof, hostRow, hostConfig, '2026-12-20T00:00:00Z', 322863, nowMs),
    ).toBe(true);
    expect(
      verifyHostBootProof(
        proof.replace('{', '{"extra":1,'),
        hostRow,
        hostConfig,
        '2026-12-20T12:00:00Z',
        4321,
        nowMs,
      ),
    ).toBe(false);
    expect(
      verifyHostBootProof(
        proof.replace(
          '.minepanel-restore-sentinel-33333333-3333-4333-8333-333333333333',
          '.minepanel-restore-sentinel-44444444-4444-4444-8444-444444444444',
        ),
        hostRow,
        hostConfig,
        '2026-12-20T12:00:00Z',
        4321,
        nowMs,
      ),
    ).toBe(false);
  });

  it('stops without swapping when authorization or flags change mid-run', async () => {
    const { internals } = makeService();
    const classify = jest.fn().mockResolvedValue(undefined);
    internals.classifyFailure = classify;
    internals.load = jest.fn().mockResolvedValue({ ...row });
    internals.updatePhase = jest
      .fn()
      .mockImplementation(async (_row, _from, to, status) => ({ ...row, phase: to, status }));
    internals.assertExecutionAllowed = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new RestoreAuthorizationLostError());
    internals.runWorker = jest.fn().mockResolvedValue({ status: 'STAGED' });
    internals.runAgent = jest.fn();
    await internals.run(row.id, testConfig);
    expect(internals.runAgent).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it('reconciles abandoned phases with canonical orientation and audited row locks', async () => {
    type RestoreUpdate = Partial<Pick<RestoreRow, 'status' | 'phase' | 'errorCode' | 'finishedAt'>>;
    type StartupRow = Pick<
      RestoreRow,
      'id' | 'serverId' | 'backupId' | 'actorId' | 'phase' | 'status' | 'attempts'
    >;
    const makeHarness = (initial: StartupRow[], inspectStatus?: string) => {
      const rows = new Map(initial.map((value) => [value.id, { ...value }]));
      const updates: RestoreUpdate[] = [];
      const events = jest.fn().mockResolvedValue(undefined);
      const audit = jest.fn().mockResolvedValue(undefined);
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              for: async () => [rows.get('r1')].filter((value) => value !== undefined),
              limit: async () => [rows.get('r1')].filter((value) => value !== undefined),
            }),
          }),
        }),
        update: () => ({
          set: (value: RestoreUpdate) => ({
            where: () => ({
              returning: async () => {
                const current = rows.get('r1');
                if (current === undefined) return [];
                updates.push(value);
                rows.set('r1', { ...current, ...value });
                return [rows.get('r1')];
              },
            }),
          }),
        }),
      };
      const db = {
        select: () => ({
          from: () => ({ where: async () => [...rows.values()] }),
        }),
        transaction: async (callback: (value: typeof tx) => Promise<void>) => callback(tx),
      };
      let transactionOpen = false;
      let inspectSawOpenTransaction = false;
      let txQueue = Promise.resolve();
      db.transaction = async (callback: (value: typeof tx) => Promise<void>) => {
        const run = txQueue.then(async () => {
          transactionOpen = true;
          try {
            return await callback(tx);
          } finally {
            transactionOpen = false;
          }
        });
        txQueue = run.catch(() => undefined);
        return run;
      };
      const service = new RestoreExecutionService(
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test-only Drizzle double
        db as never,
        configService,
        undefined!,
        undefined!,
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test-only AuditService double
        { record: audit } as never,
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test-only SystemEventsService double
        { emit: events } as never,
      );
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- test-only view of the private runAgent
      const internals = service as unknown as Internals & {
        runAgent: jest.Mock;
      };
      internals.runAgent = jest.fn().mockImplementation(async () => {
        if (transactionOpen) inspectSawOpenTransaction = true;
        return {
          version: 1,
          verb: 'inspect',
          server_id: initial[0]?.serverId,
          restore_id: initial[0]?.id,
          attempt: initial[0]?.attempts,
          status: inspectStatus,
          live_inode: 1,
          candidate_inode: 2,
          live_sentinel: '.minepanel-restore-sentinel-live',
          candidate_sentinel: '.minepanel-restore-sentinel-candidate',
        };
      });
      return {
        service,
        internals,
        updates,
        events,
        audit,
        rows,
        inspectSawOpenTransaction: () => inspectSawOpenTransaction,
      };
    };
    const base = {
      id: 'r1',
      serverId: row.serverId,
      backupId: row.backupId,
      actorId: row.actorId,
      status: 'RUNNING' as const,
      attempts: 1,
    };

    const extract = makeHarness([{ ...base, phase: 'EXTRACTING' }]);
    await extract.service.onModuleInit();
    expect(extract.updates[0]).toEqual(
      expect.objectContaining({ status: 'FAILED', phase: 'FAILED', errorCode: 'RESTORE_ABORTED' }),
    );

    const prepared = makeHarness([{ ...base, phase: 'EXCHANGE_INTENT' }], 'PREPARED');
    await prepared.service.onModuleInit();
    expect(prepared.updates[0]).toEqual(expect.objectContaining({ status: 'FAILED' }));
    expect(prepared.inspectSawOpenTransaction()).toBe(false);

    const exchanged = makeHarness([{ ...base, phase: 'EXCHANGE_INTENT' }], 'EXCHANGED');
    await exchanged.service.onModuleInit();
    expect(exchanged.updates[0]).toEqual(
      expect.objectContaining({ status: 'NEEDS_ROLLBACK', phase: 'NEEDS_ROLLBACK' }),
    );
    expect(exchanged.inspectSawOpenTransaction()).toBe(false);

    const unknown = makeHarness([{ ...base, phase: 'EXCHANGE_INTENT' }]);
    unknown.internals.runAgent.mockResolvedValue({ status: 'PREPARED' });
    await unknown.service.onModuleInit();
    expect(unknown.updates[0]).toEqual(expect.objectContaining({ status: 'AMBIGUOUS' }));

    const swapped = makeHarness([{ ...base, phase: 'SWAPPED' }]);
    await swapped.service.onModuleInit();
    expect(swapped.updates[0]).toEqual(expect.objectContaining({ status: 'NEEDS_ROLLBACK' }));

    const staleAttempt = makeHarness([{ ...base, phase: 'STAGED' }]);
    const bumped = staleAttempt.rows.get('r1');
    if (bumped === undefined) throw new Error('race fixture missing');
    bumped.attempts = 2;
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- test fixture supplies the row fields the CAS reads
    const staleRow = { ...base, phase: 'STAGED' } as RestoreRow;
    await staleAttempt.internals.applyStartupAbort(staleRow, 'FAILED');
    expect(staleAttempt.updates).toHaveLength(0);
    expect(staleAttempt.audit).not.toHaveBeenCalled();

    const zero = makeHarness([{ ...base, phase: 'STAGED' }]);
    // Two startups race the same row: row lock + terminal re-read allow one update/audit.
    await Promise.all([zero.service.onModuleInit(), zero.service.onModuleInit()]);
    expect(zero.updates).toHaveLength(1);
    expect(zero.audit).toHaveBeenCalledTimes(1);
  });
});
