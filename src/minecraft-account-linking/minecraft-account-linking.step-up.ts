/* eslint-disable anti-slop/no-runtime-typeof */
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type GoogleTokenClaims, GoogleTokenService } from 'src/auth/google-token.service';
import * as password from 'src/auth/password';
import { verifySync } from 'src/auth/totp';
import { decrypt } from 'src/common/crypto.util';

const TOTP_WINDOW_SECONDS = 30;
const GOOGLE_STEP_UP_DEADLINE_MS = 3_000;

export interface MinecraftStepUpCredentialSnapshot {
  readonly passwordHash: string | null;
  readonly googleId: string | null;
  readonly totpEnabled: boolean;
  readonly totpSecret: string | null;
}

export const snapshotFromStepUpUser = (user: MinecraftStepUpCredentialSnapshot) => ({
  passwordHash: user.passwordHash,
  googleId: user.googleId,
  totpEnabled: user.totpEnabled,
  totpSecret: user.totpSecret,
});

export const sameStepUpSnapshot = (
  left: MinecraftStepUpCredentialSnapshot,
  right: MinecraftStepUpCredentialSnapshot,
): boolean =>
  left.passwordHash === right.passwordHash &&
  left.googleId === right.googleId &&
  left.totpEnabled === right.totpEnabled &&
  left.totpSecret === right.totpSecret;

@Injectable()
export class MinecraftStepUpVerifier {
  private readonly encryptionKey: string;

  constructor(
    configService: ConfigService,
    @Inject(GoogleTokenService) private readonly googleTokenService: GoogleTokenService,
  ) {
    const key = configService.get<string>('ENCRYPTION_KEY');
    if (!key || !/^[\da-f]{64}$/iu.test(key)) {
      throw new Error('Invalid ENCRYPTION_KEY: expected 64 hexadecimal characters (32 bytes).');
    }
    this.encryptionKey = key;
  }

  async verifyPassword(passwordInput: string, passwordHash: string): Promise<boolean> {
    if (!password.isPasswordWithinByteLimit(passwordInput)) return false;
    try {
      return await password.compare(passwordInput, passwordHash);
    } catch {
      return false;
    }
  }

  verifyTotp(
    user: { totpEnabled: boolean; totpSecret: string | null },
    token: string | undefined,
  ): boolean {
    if (!user.totpEnabled || user.totpSecret === null || token === undefined) return false;
    if (!/^\d{6}$/u.test(token)) return false;
    try {
      return verifySync({
        secret: decrypt(user.totpSecret, this.encryptionKey),
        token,
        epochTolerance: TOTP_WINDOW_SECONDS,
      }).valid;
    } catch {
      return false;
    }
  }

  // P2-6: bound the wait on the Google verifier; the underlying library call
  // is not cancellable, so a late result is discarded and never used.
  async verifyGoogleCredential(credential: string): Promise<GoogleTokenClaims | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), GOOGLE_STEP_UP_DEADLINE_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return await Promise.race([
        this.googleTokenService.verifyCredential(credential).catch(() => null),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
