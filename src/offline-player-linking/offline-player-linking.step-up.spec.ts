/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import { ConfigService } from '@nestjs/config';
import { type GoogleIdTokenVerifier, GoogleTokenService } from 'src/auth/google-token.service';
import * as totp from 'src/auth/totp';
import { encrypt } from 'src/common/crypto.util';
import { OfflineStepUpVerifier } from './offline-player-linking.step-up';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const GOOGLE_CLIENT_ID = 'item13-google-client.apps.googleusercontent.com';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const NONCE = 'A'.repeat(43);

interface GooglePayload {
  iss: string;
  sub: string;
  email: string;
  email_verified: boolean;
  nonce: string;
  iat: number;
  exp: number;
}

const googlePayload = (): GooglePayload => {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://accounts.google.com',
    sub: 'google-sub-1',
    email: 'googler@example.test',
    email_verified: true,
    nonce: NONCE,
    iat: now,
    exp: now + 300,
  };
};

interface GoogleDouble {
  readonly verifier: GoogleIdTokenVerifier;
  readonly calls: () => number;
}

const createGoogleDouble = (handler: (token: string) => Promise<GooglePayload>): GoogleDouble => {
  let calls = 0;
  const verifier: GoogleIdTokenVerifier = {
    verifyIdToken: async (options) => {
      calls += 1;
      const payload = await handler(options.idToken);
      return { getPayload: () => payload };
    },
  };
  return { verifier, calls: () => calls };
};

const build = (verifier: GoogleIdTokenVerifier): OfflineStepUpVerifier => {
  const config = new ConfigService({ ENCRYPTION_KEY, GOOGLE_CLIENT_ID });
  return new OfflineStepUpVerifier(config, new GoogleTokenService(config, verifier));
};

describe('offline step-up verifier', () => {
  it('verifies live TOTP codes only when enabled with a matching secret', () => {
    const double = createGoogleDouble(async () => googlePayload());
    const stepUp = build(double.verifier);
    const secretEncrypted = encrypt(TOTP_SECRET, ENCRYPTION_KEY);
    const spy = jest.spyOn(totp, 'verifySync').mockReturnValue({ valid: true });
    try {
      const user = { totpEnabled: true, totpSecret: secretEncrypted };
      expect(stepUp.verifyTotp(user, '123456')).toBe(true);
      expect(spy).toHaveBeenCalledWith({
        secret: TOTP_SECRET,
        token: '123456',
        epochTolerance: 30,
      });
      spy.mockReturnValue({ valid: false });
      expect(stepUp.verifyTotp(user, '000000')).toBe(false);
      expect(stepUp.verifyTotp(user, undefined)).toBe(false);
      expect(stepUp.verifyTotp({ totpEnabled: false, totpSecret: secretEncrypted }, '123456')).toBe(
        false,
      );
      expect(stepUp.verifyTotp({ totpEnabled: true, totpSecret: 'not-a-secret' }, '123456')).toBe(
        false,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('holds a two-slot no-queue Google capacity and returns verified claims', async () => {
    const double = createGoogleDouble(async () => googlePayload());
    const stepUp = build(double.verifier);
    expect(stepUp.googleSlotsInUseCount()).toBe(0);
    expect(stepUp.tryAcquireGoogleSlot()).toBe(true);
    expect(stepUp.tryAcquireGoogleSlot()).toBe(true);
    expect(stepUp.tryAcquireGoogleSlot()).toBe(false);
    stepUp.releaseGoogleSlot();
    expect(stepUp.tryAcquireGoogleSlot()).toBe(true);
    expect(stepUp.googleSlotsInUseCount()).toBe(2);
    stepUp.releaseGoogleSlot();
    stepUp.releaseGoogleSlot();
    expect(stepUp.googleSlotsInUseCount()).toBe(0);

    const claims = await stepUp.verifyGoogleCredential('credential');
    expect(claims).toMatchObject({ sub: 'google-sub-1', nonce: NONCE });
    expect(double.calls()).toBe(1);
  });

  it('discards a stalled Google verification after the bounded deadline', async () => {
    const double = createGoogleDouble(
      () =>
        new Promise<GooglePayload>((resolve) => {
          const timer = setTimeout(() => resolve(googlePayload()), 5_000);
          if (typeof timer.unref === 'function') timer.unref();
        }),
    );
    const stepUp = build(double.verifier);
    jest.useFakeTimers();
    try {
      const pending = stepUp.verifyGoogleCredential('credential');
      await Promise.resolve();
      jest.advanceTimersByTime(3_100);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
