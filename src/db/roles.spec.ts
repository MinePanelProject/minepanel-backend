import { parseDistinctRoleUrls, parseRoleFromUrl, provisionDatabaseRoles } from './roles';

const expectSafeError = (action: () => void, secrets: string[]): string => {
  let message = '';
  try {
    action();
  } catch (error) {
    message = error instanceof Error ? error.message : '';
  }
  expect(message).not.toBe('');
  for (const secret of secrets) {
    if (secret.length > 0) {
      expect(message).not.toContain(secret);
    }
  }
  return message;
};

describe('database role URL parsing', () => {
  it('parses percent-encoded role, password and database names', () => {
    const parsed = parseRoleFromUrl(
      'postgresql://minepanel%5Fowner:p%40ss%25word@localhost:5432/my%5Fdb',
    );
    expect(parsed).toEqual({
      role: 'minepanel_owner',
      password: 'p@ss%word',
      database: 'my_db',
      host: 'localhost',
      port: '5432',
    });
  });

  it('rejects empty passwords, control characters and backslashes without leaking the URL', () => {
    const invalidPasswords = [
      '',
      'bad%00password',
      'bad%0Apassword',
      'bad%0Dpassword',
      'bad%09password',
      'bad%7Fpassword',
      'bad%5Cpassword',
    ];
    for (const password of invalidPasswords) {
      const value = `postgresql://minepanel_owner:${password}@localhost:5432/my_db`;
      expectSafeError(() => parseRoleFromUrl(value), [value]);
    }
  });

  it.each([
    'UpperCase',
    'with%20space',
    'with%3Bsemicolon',
    '1leading',
    'hyphen-role',
    'x'.repeat(64),
  ])('rejects invalid role name %s without leaking the URL', (role) => {
    const value = `postgresql://${role}:secret-password@localhost:5432/my_db`;
    expectSafeError(() => parseRoleFromUrl(value), [value, 'secret-password']);
  });

  it('rejects non-postgres protocols and malformed URLs', () => {
    expectSafeError(
      () => parseRoleFromUrl('http://owner:password@localhost/my_db'),
      ['password', 'http://'],
    );
    expectSafeError(() => parseRoleFromUrl('not a url'), ['not a url']);
    expectSafeError(
      () => parseRoleFromUrl('postgresql://owner:password@localhost:5432/'),
      ['password'],
    );
  });

  it('rejects the same runtime and migration role and database mismatch', () => {
    const sameRole = 'postgresql://shared_role:secret-password@localhost:5432/my_db';
    expectSafeError(() => parseDistinctRoleUrls(sameRole, sameRole), [sameRole, 'secret-password']);
    try {
      parseDistinctRoleUrls(sameRole, sameRole);
    } catch (error) {
      expect(error instanceof Error ? error.message : '').toBe(
        'runtime role must not be the migration role',
      );
    }

    expectSafeError(
      () =>
        parseDistinctRoleUrls(
          'postgresql://minepanel_owner:owner-password@localhost:5432/db_one',
          'postgresql://minepanel_app:app-password@localhost:5432/db_two',
        ),
      ['owner-password', 'app-password', 'db_one', 'db_two'],
    );
  });

  it('rejects same-role provisioning before opening any database connection', async () => {
    const sameRole = 'postgresql://shared_role:secret-password@localhost:5432/my_db';
    await expect(
      provisionDatabaseRoles({
        adminUrl: 'postgresql://postgres:admin-password@localhost:5432/my_db',
        ownerUrl: sameRole,
        appUrl: sameRole,
      }),
    ).rejects.toThrow('runtime role must not be the migration role');
  });

  it('rejects an admin URL whose role matches the migration or runtime role before connecting', async () => {
    const ownerUrl = 'postgresql://minepanel_owner:owner-password@127.0.0.1:1/my_db';
    const appUrl = 'postgresql://minepanel_app:app-password@127.0.0.1:1/my_db';
    for (const adminUrl of [ownerUrl, appUrl]) {
      await expect(provisionDatabaseRoles({ adminUrl, ownerUrl, appUrl })).rejects.toThrow(
        'ADMIN_DATABASE_URL role must differ from the migration and runtime roles',
      );
    }
  });

  it('rejects angle-bracket placeholder passwords', () => {
    for (const password of ['%3Cpassword%3E', 'bad%3Cpassword', 'bad%3Epassword']) {
      const value = `postgresql://minepanel_owner:${password}@localhost:5432/my_db`;
      expectSafeError(() => parseRoleFromUrl(value), [value]);
    }
  });

  it('rejects mismatched host or port across role URLs', async () => {
    const hostMismatch = (): void => {
      parseDistinctRoleUrls(
        'postgresql://minepanel_owner:owner-password@localhost:5432/my_db',
        'postgresql://minepanel_app:app-password@127.0.0.1:5432/my_db',
      );
    };
    expect(expectSafeError(hostMismatch, [])).toBe(
      'migration and runtime database URLs must target the same host and port',
    );
    await expect(
      provisionDatabaseRoles({
        adminUrl: 'postgresql://postgres:admin-password@127.0.0.1:2/my_db',
        ownerUrl: 'postgresql://minepanel_owner:owner-password@127.0.0.1:1/my_db',
        appUrl: 'postgresql://minepanel_app:app-password@127.0.0.1:1/my_db',
      }),
    ).rejects.toThrow(
      'admin, migration and runtime database URLs must target the same host and port',
    );
  });
});
