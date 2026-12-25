import type { ConfigService } from '@nestjs/config';
import type { DrizzleDB } from 'src/db/db.module';
import {
  digestCode,
  generateCode,
  NOTIFICATIONS_SMTP_SEND,
  NOTIFICATIONS_WEBHOOK_SEND,
  NotificationDeliveryService,
  normalizeCode,
  verificationPepper,
} from './notification-delivery.service';

const makeConfig = (values: Record<string, string | undefined>): ConfigService =>
  // SAFETY: ConfigService.get only reads the provided static map in this unit test.
  ({ get: (key: string) => values[key] }) as ConfigService;

interface UntouchableDb {
  db: DrizzleDB;
  touches: () => number;
}

const makeUntouchableDb = (): UntouchableDb => {
  let touches = 0;
  // SAFETY: the disabled-path test never touches the database; any property access throws.
  const db = new Proxy(
    {},
    {
      get() {
        touches += 1;
        throw new Error('database touched while notifications are disabled');
      },
    },
  ) as DrizzleDB;
  return { db, touches: () => touches };
};

describe('NotificationDeliveryService disabled paths', () => {
  it('does no SQL, work or transport when both flags are off or invalid', async () => {
    const cases: Array<Record<string, string | undefined>> = [
      {},
      { SERVER_NOTIFICATIONS_ENABLED: 'false' },
      { SERVER_NOTIFICATIONS_ENABLED: 'TRUE' },
      { SERVER_NOTIFICATIONS_SMTP_ENABLED: 'true' },
      {
        SERVER_NOTIFICATIONS_ENABLED: 'true',
        SERVER_NOTIFICATIONS_SMTP_ENABLED: 'false',
      },
      {
        SERVER_NOTIFICATIONS_ENABLED: 'true',
        SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: 'true',
      },
    ];
    for (const env of cases) {
      const { db, touches } = makeUntouchableDb();
      const transport = jest.fn();
      const service = new NotificationDeliveryService(db, makeConfig(env), transport);
      service.onApplicationBootstrap();
      expect(await service.runOnce()).toBe(false);
      await service.reaperPass();
      await service.cleanupPass();
      expect(touches()).toBe(0);
      expect(transport).not.toHaveBeenCalled();
      service.onModuleDestroy();
    }
  });
});

describe('verification code primitives', () => {
  it('generates bounded high-entropy base32 codes and normalizes confirmation input', () => {
    const code = generateCode();
    expect(code).toMatch(/^[A-Z2-9]{12}$/u);
    expect(generateCode()).not.toBe(code);
    expect(normalizeCode('abcd-efgh-jklm')).toBe('ABCDEFGHJKLM');
    expect(normalizeCode('  AbC2-3456-789A ')).toBe('ABC23456789A');
  });

  it('derives a challenge-bound, pepper-dependent constant-length digest', () => {
    const pepper = verificationPepper('jwt-secret-a');
    const otherPepper = verificationPepper('jwt-secret-b');
    const digest = digestCode(pepper, 'challenge-1', 'abcd-efgh-jklm');
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(digestCode(pepper, 'challenge-1', 'ABCDEFGHJKLM')).toBe(digest);
    expect(digestCode(pepper, 'challenge-2', 'abcd-efgh-jklm')).not.toBe(digest);
    expect(digestCode(otherPepper, 'challenge-1', 'abcd-efgh-jklm')).not.toBe(digest);
  });

  it('exports the SMTP and webhook sender injection tokens', () => {
    expect(NOTIFICATIONS_SMTP_SEND).toBe('NOTIFICATIONS_SMTP_SEND');
    expect(NOTIFICATIONS_WEBHOOK_SEND).toBe('NOTIFICATIONS_WEBHOOK_SEND');
  });
});
