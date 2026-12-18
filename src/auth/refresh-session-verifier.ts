import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { and, eq, gt } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { refreshTokens } from 'src/db/schema';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import { hashRefreshTokenId } from './refresh-token-id';

export type VerifiedRefreshSession = Readonly<{
  refreshRowId: string;
  refreshExp: number;
}>;

type JwtClaimsCandidate = {
  sub?: unknown;
  type?: unknown;
  jti?: unknown;
  exp?: unknown;
  temporaryAuth?: unknown;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

type RefreshClaims = {
  sub: string;
  type: 'refresh';
  jti: string;
  exp: number;
  temporaryAuth?: boolean;
};

const parseRefreshClaims = (candidate: unknown): RefreshClaims | null => {
  try {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return null;
    }
    const proto = Object.getPrototypeOf(candidate);
    if (proto !== Object.prototype && proto !== null) return null;
    // SAFETY: JwtService.verifyAsync is the producer; own-property and per-field checks validate the narrowed shape.
    const claims = candidate as JwtClaimsCandidate;
    if (
      !Object.hasOwn(claims, 'sub') ||
      !Object.hasOwn(claims, 'type') ||
      !Object.hasOwn(claims, 'jti') ||
      !Object.hasOwn(claims, 'exp')
    ) {
      return null;
    }
    const { sub, type, jti, exp, temporaryAuth } = claims;
    if (
      typeof sub !== 'string' ||
      sub.length === 0 ||
      type !== 'refresh' ||
      typeof jti !== 'string' ||
      jti.length === 0 ||
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      !Number.isInteger(exp) ||
      exp <= 0 ||
      (temporaryAuth !== undefined && typeof temporaryAuth !== 'boolean')
    ) {
      return null;
    }
    const parsed: RefreshClaims = { sub, type: 'refresh', jti, exp };
    if (temporaryAuth === true) parsed.temporaryAuth = true;
    return parsed;
  } catch {
    return null;
  }
};

/**
 * Non-rotating refresh-session verification for per-capability streaming
 * tickets (D-6). It verifies signature/expiry/purpose/jti/subject and the
 * unexpired refresh row (digest + userId) without consuming the session.
 */
@Injectable()
export class RefreshSessionVerifier {
  constructor(
    private readonly jwtService: JwtService,
    @Inject(DRIZZLE) private readonly db: Pick<DrizzleDB, 'select'>,
  ) {}

  async verify(
    rawRefreshToken: string | undefined,
    principalId: string,
  ): Promise<VerifiedRefreshSession> {
    if (!isNonEmptyString(rawRefreshToken)) {
      throw new ConsoleSessionInvalidError();
    }

    let verified: unknown;
    try {
      verified = await this.jwtService.verifyAsync(rawRefreshToken);
    } catch {
      throw new ConsoleSessionInvalidError();
    }

    const claims = parseRefreshClaims(verified);
    if (claims === null || claims.sub !== principalId || claims.temporaryAuth === true) {
      throw new ConsoleSessionInvalidError();
    }

    let rows: Array<{ id: string; expiresAt: Date }>;
    try {
      rows = await this.db
        .select({ id: refreshTokens.id, expiresAt: refreshTokens.expiresAt })
        .from(refreshTokens)
        .where(
          and(
            eq(refreshTokens.tokenIdHash, hashRefreshTokenId(claims.jti)),
            eq(refreshTokens.userId, principalId),
            gt(refreshTokens.expiresAt, new Date()),
          ),
        )
        .limit(1);
    } catch {
      throw new ConsoleStreamStateUnavailableError();
    }

    const row = rows[0];
    if (row === undefined || row.expiresAt.getTime() <= Date.now()) {
      throw new ConsoleSessionInvalidError();
    }

    return Object.freeze({
      refreshRowId: row.id,
      refreshExp: Math.min(claims.exp * 1000, row.expiresAt.getTime()),
    });
  }
}
