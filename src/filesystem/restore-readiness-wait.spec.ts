import { RestoreExecutionService } from './restore-execution.service';

type Internals = {
  waitForBootProof(containerId: string, startedAt: string): Promise<boolean>;
  waitForStartAuthority(containerId: string): Promise<{ startedAt: string; pid: number }>;
};

const startedAt = '2026-12-21T14:41:30.720886796Z';

const make = (inspects: unknown[], logs = '') => {
  const docker = {
    inspectContainer: jest
      .fn()
      .mockResolvedValueOnce(inspects[0])
      .mockResolvedValueOnce(inspects[1] ?? inspects[0])
      .mockResolvedValue({
        running: true,
        status: 'running',
        startedAt,
      }),
    readRestoreContainerLogs: jest.fn().mockResolvedValue(logs),
  };
  const service = new RestoreExecutionService(
    undefined!,
    undefined!,
    // SAFETY: test-only fake of DockerService; readRestoreContainerLogs and
    // inspectContainer are the only members waitForBootProof calls.
    docker as never,
    undefined!,
    undefined!,
    undefined!,
  );
  // SAFETY: test-only runtime view of a private method; the fake DockerService
  // above provides the exact members this path reads.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
  return service as unknown as Internals;
};

describe('restore readiness wait', () => {
  it('waits through the created/running start race before reading logs', async () => {
    const internals = make(
      [
        { running: false, status: 'created', startedAt },
        { running: true, status: 'running', startedAt },
      ],
      '2026-12-21T14:43:12.123456789Z [14:43:12] [Server thread/INFO]: Done (101.531s)! For help, type "help"',
    );
    await expect(internals.waitForBootProof('cid', startedAt)).resolves.toBe(true);
  });

  it('fails closed when the container exited before readiness', async () => {
    const internals = make([{ running: false, status: 'exited', startedAt }]);
    await expect(internals.waitForBootProof('cid', startedAt)).resolves.toBe(false);
  });

  it('polls a zero/created inspect until the exact running StartedAt is authoritative', async () => {
    const inspectRestoreContainer = jest
      .fn()
      .mockResolvedValueOnce({ running: false, status: 'created', startedAt: '', pid: 0 })
      .mockResolvedValueOnce({ running: true, status: 'running', startedAt, pid: 4242 });
    const service = new RestoreExecutionService(
      undefined!,
      undefined!,
      // SAFETY: test-only fake of the single DockerService member the authority poll reads.
      { inspectRestoreContainer } as never,
      undefined!,
      undefined!,
      undefined!,
    );
    // SAFETY: test-only runtime view of a private method; the fake above implements its exact reads.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
    const internals = service as unknown as Internals;
    await expect(internals.waitForStartAuthority('cid')).resolves.toEqual({ startedAt, pid: 4242 });
    expect(inspectRestoreContainer).toHaveBeenCalledTimes(2);
  });
});
