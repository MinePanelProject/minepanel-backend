/* eslint-disable anti-slop/no-runtime-typeof */
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type GoogleTokenClaims, GoogleTokenService } from 'src/auth/google-token.service';
import * as password from 'src/auth/password';
import { verifySync } from 'src/auth/totp';
import { decrypt } from 'src/common/crypto.util';

const TOTP_WINDOW_SECONDS = 30;
const GOOGLE_STEP_UP_DEADLINE_MS = 3_000;
const GOOGLE_SLOT_CAPACITY = 2;

export interface OfflineTotpUser {
  readonly totpEnabled: boolean;
  readonly totpSecret: string | null;
}

/**
 * Live step-up verification for offline player linking. No credential snapshot
 * or prepare-time state is stored anywhere: callers verify against the current
 * live hash/subject and recheck that binding under the user lock.
 */
@Injectable()
export class OfflineStepUpVerifier {
  private readonly encryptionKey: string;
  private googleSlotsInUse = 0;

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

  verifyTotp(user: OfflineTotpUser, token: string | undefined): boolean {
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

  /** Two-slot, no-queue Google verification capacity; fail closed when busy. */
  tryAcquireGoogleSlot(): boolean {
    if (this.googleSlotsInUse >= GOOGLE_SLOT_CAPACITY) return false;
    this.googleSlotsInUse += 1;
    return true;
  }

  releaseGoogleSlot(): void {
    if (this.googleSlotsInUse > 0) this.googleSlotsInUse -= 1;
  }

  googleSlotsInUseCount(): number {
    return this.googleSlotsInUse;
  }

  /**
   * Bound the wait on the Google verifier; the underlying library call is not
   * cancellable, so a late result is discarded and never used.
   */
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
