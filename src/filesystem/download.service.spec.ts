import { serverBackups, users } from 'src/db/schema';
import { BackupsDownloadService, type DownloadStream } from './download.service';

type DbMock = {
  select: jest.Mock;
};

type ServersMock = {
  findVisibleServerForConsole: jest.Mock;
};

type ConfigMock = {
  get: jest.Mock;
};

type VerifierMock = {
  verify: jest.Mock;
};

type TableDouble = typeof users | typeof serverBackups;

const completeRow = {
  id: '22222222-2222-4222-8222-222222222222',
  serverId: '11111111-1111-4111-8111-111111111111',
  status: 'SUCCEEDED',
  archiveBytes: 6,
  archiveSha256: 'a'.repeat(64),
  manifestSha256: 'b'.repeat(64),
  entryCount: 1,
  sourceBytes: 6,
  largestFileBytes: 6,
  minecraftVersionAtClaim: '1.21.1',
};

const makeDb = (backupRows: unknown[]): DbMock => ({
  select: jest.fn(() => ({
    from: jest.fn((table: TableDouble) => {
      if (table === users) {
        return {
          where: jest.fn(() => ({
            limit: jest
              .fn()
              .mockResolvedValue([{ role: 'ADMIN', status: 'ACTIVE', mustChangePassword: false }]),
          })),
        };
      }
      if (table === serverBackups) {
        return {
          where: jest.fn(() => ({
            limit: jest.fn().mockResolvedValue(backupRows),
          })),
        };
      }
      throw new Error('unexpected table');
    }),
  })),
});

const makeConfig = (): ConfigMock => ({
  get: jest.fn((key: string) => (key === 'SERVER_FILESYSTEM_ENABLED' ? 'true' : undefined)),
});

const makeVerifier = (): VerifierMock => ({
  verify: jest.fn().mockResolvedValue({
    refreshRowId: 'refresh-row',
    refreshExp: Date.now() + 60_000,
  }),
});

// SAFETY: recheck never reads the body; this inert double satisfies the stream shape.
const inertBody = {} as never;

const makeStream = (): DownloadStream => ({
  kind: 'stream',
  body: inertBody,
  contentLength: 6,
  archiveSha256: 'a'.repeat(64),
  transferId: 'transfer-1',
  principal: { id: 'admin-1', role: 'ADMIN' },
  serverId: '11111111-1111-4111-8111-111111111111',
  backupId: '22222222-2222-4222-8222-222222222222',
  refreshToken: 'refresh-token',
  refreshRowId: 'refresh-row',
  refreshExp: Date.now() + 60_000,
  startedAt: Date.now(),
  abort: jest.fn(),
});

const makeService = (
  db: DbMock,
  config: ConfigMock,
  servers: ServersMock,
  verifier: VerifierMock,
): BackupsDownloadService => {
  // SAFETY: recheck consumes only the Drizzle select/from/where/limit chain; this double supplies it.
  const dbDouble = db as never;
  // SAFETY: ConfigService is consumed only through get().
  const configDouble = config as never;
  // SAFETY: ServersService is consumed only through findVisibleServerForConsole().
  const serversDouble = servers as never;
  // SAFETY: recheck never calls HelperClient.
  const helperDouble = {} as never;
  // SAFETY: RefreshSessionVerifier is consumed only through verify().
  const verifierDouble = verifier as never;
  // SAFETY: recheck never calls AuditService.
  const auditDouble = {} as never;
  return new BackupsDownloadService(
    dbDouble,
    configDouble,
    serversDouble,
    helperDouble,
    verifierDouble,
    auditDouble,
  );
};

describe('BackupsDownloadService recheck', () => {
  it('stops a transfer when server visibility is removed mid-stream', async () => {
    const db = makeDb([completeRow]);
    const servers: ServersMock = {
      findVisibleServerForConsole: jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null),
    };
    const service = makeService(db, makeConfig(), servers, makeVerifier());
    const stream = makeStream();
    await expect(service.recheck(stream)).resolves.toBe('OK');
    await expect(service.recheck(stream)).resolves.toBe('SESSION_REVOKED');
  });

  it('stops a transfer when the backup row is no longer complete', async () => {
    const db = makeDb([]);
    const servers: ServersMock = {
      findVisibleServerForConsole: jest.fn().mockResolvedValue({}),
    };
    const service = makeService(db, makeConfig(), servers, makeVerifier());
    await expect(service.recheck(makeStream())).resolves.toBe('SESSION_REVOKED');
  });
});
