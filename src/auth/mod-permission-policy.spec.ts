import { inspect } from 'node:util';
import type { SQL } from 'drizzle-orm';
import type { DrizzleDB } from 'src/db/db.module';
import { modPermissions } from 'src/db/schema';
import { hasModPermission } from './mod-permission-policy';

type HeldGrant = { permission: string; serverId: string | null };
type ModPermissionsTable = typeof modPermissions;
type PolicyDb = {
  db: Pick<DrizzleDB, 'select'>;
  where: jest.Mock;
  limit: jest.Mock;
  sqlSeen: () => string;
  setHeld: (held: HeldGrant[]) => void;
  setError: (error: Error | undefined) => void;
  tableSeen: () => ModPermissionsTable | undefined;
};

const makeDb = (initialHeld: HeldGrant[]): PolicyDb => {
  let held = initialHeld;
  let error: Error | undefined;
  let sqlSeen = '';
  let tableSeen: ModPermissionsTable | undefined;
  const limit = jest.fn(async () => {
    if (error) throw error;
    return held
      .filter((grant) => {
        if (!sqlSeen.includes(`value: '${grant.permission}'`)) return false;
        if (grant.serverId === null) return sqlSeen.includes('is null');
        return sqlSeen.includes(`value: '${grant.serverId}'`);
      })
      .map((grant) => ({
        id: 'perm-1',
        userId: 'user-console',
        permission: grant.permission,
        serverId: grant.serverId,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      }));
  });
  const where = jest.fn((conditions: SQL) => {
    sqlSeen = inspect(conditions, { depth: 30, maxArrayLength: 300 });
    return { limit };
  });
  const from = jest.fn((table: ModPermissionsTable) => {
    tableSeen = table;
    return { where };
  });
  const select = jest.fn(() => ({ from }));
  // SAFETY: the double provides only the select chain consumed by hasModPermission.
  const db = { select } as never;
  return {
    db,
    where,
    limit,
    sqlSeen: () => sqlSeen,
    tableSeen: () => tableSeen,
    setHeld: (next) => {
      held = next;
    },
    setError: (next) => {
      error = next;
    },
  };
};

describe('hasModPermission', () => {
  it('looks up the exact permission globally when no server id is supplied', async () => {
    const fake = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }]);
    await expect(
      hasModPermission(fake.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
      }),
    ).resolves.toBe(true);
    expect(fake.sqlSeen()).toContain(`value: 'SERVER_CONSOLE_EXECUTE'`);
    expect(fake.sqlSeen()).toContain(`value: 'user-console'`);
    expect(fake.sqlSeen()).toContain('is null');
    expect(fake.where).toHaveBeenCalledTimes(1);
    expect(fake.tableSeen()).toBe(modPermissions);
  });

  it('accepts a global or matching scoped grant when a server id is supplied', async () => {
    const fake = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: 'server-open' }]);
    await expect(
      hasModPermission(fake.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId: 'server-open',
      }),
    ).resolves.toBe(true);
    expect(fake.sqlSeen()).toContain(`value: 'server-open'`);
    expect(fake.sqlSeen()).toContain('is null');

    const globalFake = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }]);
    await expect(
      hasModPermission(globalFake.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId: 'server-open',
      }),
    ).resolves.toBe(true);

    const otherScopedFake = makeDb([
      { permission: 'SERVER_CONSOLE_EXECUTE', serverId: 'server-other' },
    ]);
    await expect(
      hasModPermission(otherScopedFake.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId: 'server-open',
      }),
    ).resolves.toBe(false);
  });

  it('treats an absent serverId as global-only and rejects a scoped-only grant', async () => {
    const scopedOnly = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: 'server-open' }]);
    await expect(
      hasModPermission(scopedOnly.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
      }),
    ).resolves.toBe(false);
    expect(scopedOnly.sqlSeen()).toContain('is null');
    expect(scopedOnly.sqlSeen()).not.toContain(`value: 'server-open'`);
  });

  it('returns false without querying for an empty serverId even when a global or scoped grant exists', async () => {
    for (const held of [
      { permission: 'SERVER_CONSOLE_EXECUTE', serverId: null },
      { permission: 'SERVER_CONSOLE_EXECUTE', serverId: 'server-open' },
    ]) {
      const fake = makeDb([held]);
      await expect(
        hasModPermission(fake.db, {
          userId: 'user-console',
          permission: 'SERVER_CONSOLE_EXECUTE',
          serverId: '',
        }),
      ).resolves.toBe(false);
      expect(fake.where).not.toHaveBeenCalled();
      expect(fake.limit).not.toHaveBeenCalled();
    }
  });

  it('looks up SERVER_CONSOLE_READ and does not treat SERVER_CONSOLE_EXECUTE as it', async () => {
    const readGrant = makeDb([{ permission: 'SERVER_CONSOLE_READ', serverId: null }]);
    await expect(
      hasModPermission(readGrant.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_READ',
        serverId: 'server-open',
      }),
    ).resolves.toBe(true);
    expect(readGrant.sqlSeen()).toContain(`value: 'SERVER_CONSOLE_READ'`);

    const executeOnly = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }]);
    await expect(
      hasModPermission(executeOnly.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_READ',
        serverId: 'server-open',
      }),
    ).resolves.toBe(false);
    expect(executeOnly.sqlSeen()).toContain(`value: 'SERVER_CONSOLE_READ'`);
    expect(executeOnly.sqlSeen()).not.toContain(`value: 'SERVER_CONSOLE_EXECUTE'`);
  });

  it('does not treat SERVER_LIFECYCLE or SERVER_CONFIG grants as SERVER_CONSOLE_EXECUTE', async () => {
    for (const heldPermission of ['SERVER_LIFECYCLE', 'SERVER_CONFIG']) {
      const fake = makeDb([{ permission: heldPermission, serverId: null }]);
      await expect(
        hasModPermission(fake.db, {
          userId: 'user-console',
          permission: 'SERVER_CONSOLE_EXECUTE',
          serverId: 'server-open',
        }),
      ).resolves.toBe(false);
      expect(fake.sqlSeen()).toContain(`value: 'SERVER_CONSOLE_EXECUTE'`);
      expect(fake.sqlSeen()).not.toContain(`value: '${heldPermission}'`);
    }
  });

  it('is DB-fresh on every call so a revoked grant is denied immediately', async () => {
    const fake = makeDb([{ permission: 'SERVER_CONSOLE_EXECUTE', serverId: null }]);
    const lookup = {
      userId: 'user-console',
      permission: 'SERVER_CONSOLE_EXECUTE' as const,
      serverId: 'server-open',
    };
    await expect(hasModPermission(fake.db, lookup)).resolves.toBe(true);
    fake.setHeld([]);
    await expect(hasModPermission(fake.db, lookup)).resolves.toBe(false);
    expect(fake.limit).toHaveBeenCalledTimes(2);
  });

  it('propagates database errors to the caller instead of allowing access', async () => {
    const fake = makeDb([]);
    fake.setError(new Error('db unavailable'));
    await expect(
      hasModPermission(fake.db, {
        userId: 'user-console',
        permission: 'SERVER_CONSOLE_EXECUTE',
        serverId: 'server-open',
      }),
    ).rejects.toThrow('db unavailable');
  });
});
