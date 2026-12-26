/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { GoogleTokenService } from 'src/auth/google-token.service';
import * as totp from 'src/auth/totp';
import { encrypt } from 'src/common/crypto.util';
import {
  MinecraftStepUpVerifier,
  sameStepUpSnapshot,
  snapshotFromStepUpUser,
} from './minecraft-account-linking.step-up';

const KEY = 'a'.repeat(64);

const makeVerifier = (google: Partial<GoogleTokenService> = {}) => {
  const config = new ConfigService();
  jest
    .spyOn(config, 'get')
    .mockImplementation((key: string) => (key === 'ENCRYPTION_KEY' ? KEY : undefined));
  return new MinecraftStepUpVerifier(config, google as GoogleTokenService);
};

describe('minecraft step-up verifier', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('requires a valid encryption key', () => {
    const config = new ConfigService();
    jest.spyOn(config, 'get').mockReturnValue(undefined);
    expect(() => new MinecraftStepUpVerifier(config, {} as GoogleTokenService)).toThrow(
      'Invalid ENCRYPTION_KEY',
    );
  });

  it('verifies password within byte bounds via bcrypt helper', async () => {
    const verifier = makeVerifier();
    const hash = await bcrypt.hash('correct horse', 4);
    await expect(verifier.verifyPassword('correct horse', hash)).resolves.toBe(true);
    await expect(verifier.verifyPassword('wrong horse', hash)).resolves.toBe(false);
    await expect(verifier.verifyPassword('x'.repeat(73), hash)).resolves.toBe(false);
  });

  it('verifies enrolled TOTP through the existing window semantics only', () => {
    const verifier = makeVerifier();
    const secret = 'JBSWY3DPEHPK3PXP';
    const encryptedSecret = encrypt(secret, KEY);
    const spy = jest.spyOn(totp, 'verifySync');
    spy.mockReturnValueOnce({ valid: true });
    expect(verifier.verifyTotp({ totpEnabled: true, totpSecret: encryptedSecret }, '123456')).toBe(
      true,
    );
    expect(spy).toHaveBeenCalledWith({ secret, token: '123456', epochTolerance: 30 });
    spy.mockReturnValueOnce({ valid: false });
    expect(verifier.verifyTotp({ totpEnabled: true, totpSecret: encryptedSecret }, '654321')).toBe(
      false,
    );
    expect(verifier.verifyTotp({ totpEnabled: false, totpSecret: encryptedSecret }, '123456')).toBe(
      false,
    );
    expect(verifier.verifyTotp({ totpEnabled: true, totpSecret: null }, '123456')).toBe(false);
    expect(verifier.verifyTotp({ totpEnabled: true, totpSecret: encryptedSecret }, 'abcdef')).toBe(
      false,
    );
    expect(verifier.verifyTotp({ totpEnabled: true, totpSecret: 'not-encrypted' }, '123456')).toBe(
      false,
    );
  });

  it('bounds Google credential verification and discards late or failed results', async () => {
    const never = new Promise<never>(() => {});
    const slow = makeVerifier({
      verifyCredential: jest.fn().mockReturnValue(never),
    });
    await expect(slow.verifyGoogleCredential('credential')).resolves.toBeNull();
    const failing = makeVerifier({
      verifyCredential: jest.fn().mockRejectedValue(new Error('unavailable')),
    });
    await expect(failing.verifyGoogleCredential('credential')).resolves.toBeNull();
    const claims = {
      sub: 'google-sub',
      email: 'user@example.com',
      emailVerified: true as const,
      nonce: 'n'.repeat(43),
    };
    const ok = makeVerifier({
      verifyCredential: jest.fn().mockResolvedValue(claims),
    });
    await expect(ok.verifyGoogleCredential('credential')).resolves.toEqual(claims);
  });

  it('compares credential snapshots for the final transaction', () => {
    const user = {
      passwordHash: 'hash',
      googleId: null,
      totpEnabled: true,
      totpSecret: 'secret',
    };
    const snapshot = snapshotFromStepUpUser(user);
    expect(sameStepUpSnapshot(snapshot, user)).toBe(true);
    expect(sameStepUpSnapshot(snapshot, { ...user, passwordHash: 'other' })).toBe(false);
    expect(sameStepUpSnapshot(snapshot, { ...user, googleId: 'google-sub' })).toBe(false);
    expect(sameStepUpSnapshot(snapshot, { ...user, totpEnabled: false })).toBe(false);
    expect(sameStepUpSnapshot(snapshot, { ...user, totpSecret: null })).toBe(false);
  });
});
