import {
  PROCESS_OWNERSHIP_REFUSAL_MESSAGES,
  ProcessOwnership,
  type ProcessOwnershipLogger,
} from './process-ownership';

const makeLogger = (): jest.Mocked<ProcessOwnershipLogger> => ({
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
});

describe('ProcessOwnership', () => {
  it('does not admit work before the ownership lock is acquired', () => {
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: makeLogger(),
    });

    expect(ownership.state).toBe('idle');
    expect(ownership.canAdmit()).toBe(false);
    expect(ownership.ownerEpoch).toBeNull();
  });

  it('fails closed with a safe log when the ownership database is unreachable', async () => {
    const logger = makeLogger();
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://secret_user:secret_pass@127.0.0.1:1/secret_db',
      logger,
      connectTimeoutSeconds: 1,
      queryTimeoutMs: 500,
    });

    await expect(ownership.startup()).resolves.toEqual({ ok: false, reason: 'error' });
    expect(ownership.state).toBe('idle');
    expect(ownership.canAdmit()).toBe(false);

    const logged = [...logger.log.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
      .flat()
      .join(' ');
    expect(logged).toContain(PROCESS_OWNERSHIP_REFUSAL_MESSAGES.error);
    expect(logged).not.toContain('secret_user');
    expect(logged).not.toContain('secret_pass');
    expect(logged).not.toContain('secret_db');
  });

  it('treats teardown before startup as a drained no-op', async () => {
    const ownership = new ProcessOwnership({
      databaseUrl: 'postgresql://unused:***@127.0.0.1:1/unused',
      logger: makeLogger(),
    });

    await expect(ownership.teardown()).resolves.toEqual({ drained: true });
    expect(ownership.canAdmit()).toBe(false);
  });
});
