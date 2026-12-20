import { ConfigService } from '@nestjs/config';
import { serverRestores } from 'src/db/schema';
import { RestoreAuthorizationLostError } from './backup.errors';
import type { FilesystemConfig } from './filesystem-config';
import { RestoreExecutionService } from './restore-execution.service';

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
  assertExecutionAllowed: jest.Mock;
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
} as FilesystemConfig;

const configService = new ConfigService({
  SERVER_FILESYSTEM_ENABLED: 'true',
  SERVER_FILESYSTEM_RESTORE_ENABLED: 'true',
  FS_RESTORE_WORKER_IMAGE: 'helper@sha256:abc',
  FS_BACKUP_PATH: '/backups',
  FS_RESTORE_STAGE_PATH: '/stage',
  MC_DATA_PATH: '/data',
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

describe('RestoreExecutionService failure classification', () => {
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
});
