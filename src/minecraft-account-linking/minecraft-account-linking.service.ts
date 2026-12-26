/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion */
import { ForbiddenException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { GoogleTokenService } from 'src/auth/google-token.service';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  minecraftAccountLinks,
  minecraftLinkStepups,
  refreshTokens,
  type UserStatus,
  users,
} from 'src/db/schema';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH,
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking.config';
import { createMinecraftStepUpNonce, sha256Hex } from './minecraft-account-linking.crypto';
import {
  minecraftLinkChanged,
  minecraftLinkConflict,
  minecraftRateLimited,
  minecraftSessionInvalid,
  minecraftStepUpRequired,
  minecraftUnavailable,
  minecraftValidation,
} from './minecraft-account-linking.errors';
import {
  type MinecraftGoogleChallengeRequest,
  type MinecraftStepUpProof,
  type MinecraftUnlinkRequest,
  totpPresenceMatches,
} from './minecraft-account-linking.proof';
import {
  MINECRAFT_RATE_LIMITS,
  MinecraftAccountLinkingRateLimiter,
  normalizeMinecraftSourceKey,
} from './minecraft-account-linking.rate-limit';
import {
  MinecraftStepUpVerifier,
  sameStepUpSnapshot,
  snapshotFromStepUpUser,
} from './minecraft-account-linking.step-up';

const STEP_UP_GOOGLE_TTL_MS = 2 * 60 * 1000;
const CLEANUP_BATCH_LIMIT = 128;
const TRANSIENT_TABLE_CAP = 128;

type MinecraftTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

interface FeatureUser {
  readonly id: string;
  readonly status: UserStatus;
  readonly mustChangePassword: boolean;
  readonly passwordHash: string | null;
  readonly googleId: string | null;
  readonly totpEnabled: boolean;
  readonly totpSecret: string | null;
}

const featureUserFields = {
  id: users.id,
  status: users.status,
  mustChangePassword: users.mustChangePassword,
  passwordHash: users.passwordHash,
  googleId: users.googleId,
  totpEnabled: users.totpEnabled,
  totpSecret: users.totpSecret,
} as const;

interface VerifiedFeatureSession {
  readonly refreshRowId: string;
  readonly refreshExp: number;
  readonly accessExp: number;
}

export interface MinecraftLinkDto {
  readonly linkId: string;
  readonly provider: 'microsoft_java';
  readonly uuid: string;
  readonly name: string;
  readonly linkedAt: string;
  readonly verifiedAt: string;
}

export interface MinecraftStatusResponse {
  readonly link: MinecraftLinkDto | null;
  readonly stepUp: 'password' | 'google' | 'unavailable';
  readonly totpRequired: boolean;
}

export interface MinecraftGoogleChallengeResponse {
  readonly nonce: string;
  readonly expiresAt: string;
}

const pgErrorCode = (error: unknown): string | null => {
  if (error === null || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause === null || typeof cause !== 'object') return null;
  const nested = (cause as { code?: unknown }).code;
  return typeof nested === 'string' ? nested : null;
};

const resultCount = (result: unknown): number => (Array.isArray(result) ? result.length : 0);

@Injectable()
export class MinecraftAccountLinkingService {
  private readonly logger = new Logger(MinecraftAccountLinkingService.name);
  private admissionChain: Promise<void> = Promise.resolve();

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
    private readonly refreshSessionVerifier: RefreshSessionVerifier,
    private readonly googleTokenService: GoogleTokenService,
    private readonly stepUpVerifier: MinecraftStepUpVerifier,
    private readonly rateLimiter: MinecraftAccountLinkingRateLimiter,
    @Inject(MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT)
    private readonly boot: MinecraftAccountLinkingBootSnapshot,
    @Inject(MINECRAFT_ACCOUNT_LINKING_BOOT_EPOCH) private readonly bootEpoch: bigint,
  ) {}

  async getStatus(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
  ): Promise<MinecraftStatusResponse> {
    this.consumeLane(
      'read:user',
      userId,
      MINECRAFT_RATE_LIMITS.readUser.limit,
      MINECRAFT_RATE_LIMITS.readUser.ttlMs,
    );
    await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.loadUser(userId);
    this.assertUsableUser(user);
    const link = await this.loadLink(userId);
    let stepUp: MinecraftStatusResponse['stepUp'] = 'unavailable';
    if (user.passwordHash !== null) {
      stepUp = 'password';
    } else if (user.googleId !== null && this.googleTokenService.isConfigured()) {
      stepUp = 'google';
    }
    return {
      link: link === null ? null : this.toLinkDto(link),
      stepUp,
      totpRequired: user.totpEnabled,
    };
  }

  async createGoogleStepUp(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    sourceIp: string | undefined,
    request: MinecraftGoogleChallengeRequest,
  ): Promise<MinecraftGoogleChallengeResponse> {
    // Gate A has no Microsoft provider flow; reject the confirm arm before
    // step-up, DB or transport work after bounded shape discrimination.
    if (request.action === 'confirm') throw minecraftUnavailable();
    this.consumeStepUpLanes(userId, sourceIp);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.loadUser(userId);
    this.assertUsableUser(user);
    if (user.passwordHash !== null || user.googleId === null) {
      throw minecraftStepUpRequired();
    }
    if (!this.googleTokenService.isConfigured()) throw minecraftUnavailable();
    const link = await this.loadLink(userId);
    if (link === null || link.linkId !== request.expectedLinkId) throw minecraftLinkChanged();
    const expiresAtMs = Math.min(
      Date.now() + STEP_UP_GOOGLE_TTL_MS,
      session.accessExp,
      session.refreshExp,
    );
    if (expiresAtMs <= Date.now()) throw minecraftSessionInvalid();
    const expiresAt = new Date(expiresAtMs);
    const nonce = createMinecraftStepUpNonce();
    const nonceDigest = sha256Hex(nonce);

    await this.withAdmissionLock(async () => {
      await this.cleanupExpiredBounded();
      try {
        await this.db.transaction(async (tx) => {
          await this.setTransactionBounds(tx);
          const lockedUser = await this.selectUser(tx, userId, 'update');
          this.assertUsableUser(lockedUser);
          if (lockedUser.passwordHash !== null || lockedUser.googleId !== user.googleId) {
            throw minecraftStepUpRequired();
          }
          const [refreshRow] = await tx
            .select({ id: refreshTokens.id })
            .from(refreshTokens)
            .where(
              and(
                eq(refreshTokens.id, session.refreshRowId),
                eq(refreshTokens.userId, userId),
                sql`${refreshTokens.expiresAt} > now()`,
              ),
            )
            .limit(1)
            .for('share');
          if (refreshRow === undefined) throw minecraftSessionInvalid();
          await tx.delete(minecraftLinkStepups).where(eq(minecraftLinkStepups.userId, userId));
          const [lockedLink] = await tx
            .select({ linkId: minecraftAccountLinks.linkId })
            .from(minecraftAccountLinks)
            .where(eq(minecraftAccountLinks.userId, userId))
            .limit(1)
            .for('update');
          if (lockedLink === undefined || lockedLink.linkId !== request.expectedLinkId) {
            throw minecraftLinkChanged();
          }
          const counts = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(minecraftLinkStepups);
          const count = counts[0]?.count ?? 0;
          if (count >= TRANSIENT_TABLE_CAP) throw minecraftRateLimited(60);
          await tx.insert(minecraftLinkStepups).values({
            userId,
            nonceDigest,
            refreshRowId: session.refreshRowId,
            bootEpoch: this.bootEpoch,
            action: 'unlink',
            linkId: lockedLink.linkId,
            expiresAt,
          });
        });
      } catch (error) {
        throw this.mapTransactionError(error);
      }
    });

    return { nonce, expiresAt: expiresAt.toISOString() };
  }

  async unlink(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    sourceIp: string | undefined,
    request: MinecraftUnlinkRequest,
  ): Promise<{ readonly changed: boolean }> {
    this.consumeStepUpLanes(userId, sourceIp);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.loadUser(userId);
    this.assertUsableUser(user);
    const link = await this.loadLink(userId);
    if (link === null) return { changed: false };
    if (link.linkId !== request.expectedLinkId) throw minecraftLinkChanged();
    if (!totpPresenceMatches(request.proof, user.totpEnabled)) throw minecraftValidation();

    let googleDigest: string | null = null;
    if (user.passwordHash !== null) {
      const proof: MinecraftStepUpProof = request.proof;
      if (proof.kind !== 'password') throw minecraftStepUpRequired();
      const passwordMatches = await this.stepUpVerifier.verifyPassword(
        proof.password,
        user.passwordHash,
      );
      if (!passwordMatches) throw minecraftStepUpRequired();
      if (user.totpEnabled && !this.stepUpVerifier.verifyTotp(user, proof.totp)) {
        throw minecraftStepUpRequired();
      }
    } else {
      if (request.proof.kind !== 'google') throw minecraftStepUpRequired();
      if (user.googleId === null || !this.googleTokenService.isConfigured()) {
        throw minecraftStepUpRequired();
      }
      const [stepup] = await this.db
        .select()
        .from(minecraftLinkStepups)
        .where(eq(minecraftLinkStepups.userId, userId))
        .limit(1);
      if (
        stepup === undefined ||
        stepup.action !== 'unlink' ||
        stepup.linkId !== link.linkId ||
        stepup.refreshRowId !== session.refreshRowId ||
        stepup.bootEpoch !== this.bootEpoch ||
        stepup.expiresAt.getTime() <= Date.now()
      ) {
        throw minecraftStepUpRequired();
      }
      if (user.totpEnabled && !this.stepUpVerifier.verifyTotp(user, request.proof.totp)) {
        throw minecraftStepUpRequired();
      }
      const claims = await this.stepUpVerifier.verifyGoogleCredential(request.proof.credential);
      if (claims === null || claims.sub !== user.googleId) throw minecraftStepUpRequired();
      const digest = sha256Hex(claims.nonce);
      if (digest !== stepup.nonceDigest) throw minecraftStepUpRequired();
      googleDigest = digest;
    }

    const snapshot = snapshotFromStepUpUser(user);
    try {
      return await this.db.transaction(async (tx) => {
        await this.setTransactionBounds(tx);
        const lockedUser = await this.selectUser(tx, userId, 'update');
        this.assertUsableUser(lockedUser);
        if (!sameStepUpSnapshot(snapshot, snapshotFromStepUpUser(lockedUser))) {
          throw minecraftStepUpRequired();
        }
        const [refreshRow] = await tx
          .select({ id: refreshTokens.id })
          .from(refreshTokens)
          .where(
            and(
              eq(refreshTokens.id, session.refreshRowId),
              eq(refreshTokens.userId, userId),
              sql`${refreshTokens.expiresAt} > now()`,
            ),
          )
          .limit(1)
          .for('share');
        if (refreshRow === undefined) throw minecraftSessionInvalid();
        if (googleDigest !== null) {
          const consumed = await tx
            .delete(minecraftLinkStepups)
            .where(
              and(
                eq(minecraftLinkStepups.userId, userId),
                eq(minecraftLinkStepups.nonceDigest, googleDigest),
                eq(minecraftLinkStepups.action, 'unlink'),
                eq(minecraftLinkStepups.linkId, request.expectedLinkId),
                eq(minecraftLinkStepups.refreshRowId, session.refreshRowId),
                eq(minecraftLinkStepups.bootEpoch, this.bootEpoch),
                sql`${minecraftLinkStepups.expiresAt} > now()`,
              ),
            )
            .returning({ userId: minecraftLinkStepups.userId });
          if (consumed.length !== 1) throw minecraftStepUpRequired();
        }
        const [lockedLink] = await tx
          .select({ linkId: minecraftAccountLinks.linkId })
          .from(minecraftAccountLinks)
          .where(eq(minecraftAccountLinks.userId, userId))
          .limit(1)
          .for('update');
        if (lockedLink === undefined) return { changed: false };
        if (lockedLink.linkId !== request.expectedLinkId) throw minecraftLinkChanged();
        const deleted = await tx
          .delete(minecraftAccountLinks)
          .where(
            and(
              eq(minecraftAccountLinks.userId, userId),
              eq(minecraftAccountLinks.linkId, request.expectedLinkId),
            ),
          )
          .returning({ linkId: minecraftAccountLinks.linkId });
        if (deleted.length !== 1) throw minecraftLinkChanged();
        const metadata = {
          provider: 'microsoft_java',
          from: 'LINKED',
          to: 'UNLINKED',
          changeKind: 'unlink',
        };
        await this.audit.record(
          {
            actor: userActor(userId),
            action: AUDIT_ACTIONS.userMinecraftLinkUnlink,
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            outcome: 'SUCCESS',
            metadata,
          },
          tx,
        );
        await this.systemEvents.emit(
          {
            type: SYSTEM_EVENT_TYPES.userMinecraftLinkChanged,
            actor: userActor(userId),
            targetType: AUDIT_TARGET_TYPES.user,
            targetId: userId,
            payload: metadata,
          },
          tx,
        );
        return { changed: true };
      });
    } catch (error) {
      throw this.mapTransactionError(error);
    }
  }

  async cleanupExpiredBounded(): Promise<{ attempts: number; stepups: number }> {
    const attempts = await this.db.execute(sql`
      DELETE FROM minecraft_link_attempts
       WHERE ctid IN (
         SELECT ctid FROM minecraft_link_attempts
          WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
          ORDER BY expires_at
          LIMIT ${CLEANUP_BATCH_LIMIT}
       )
      RETURNING user_id
    `);
    const stepups = await this.db.execute(sql`
      DELETE FROM minecraft_link_stepups
       WHERE ctid IN (
         SELECT ctid FROM minecraft_link_stepups
          WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
          ORDER BY expires_at
          LIMIT ${CLEANUP_BATCH_LIMIT}
       )
      RETURNING user_id
    `);
    const counts = { attempts: resultCount(attempts), stepups: resultCount(stepups) };
    if (counts.attempts > 0 || counts.stepups > 0) {
      this.logger.log(
        JSON.stringify({
          event: 'minecraft_link.cleanup',
          attempts: counts.attempts,
          stepups: counts.stepups,
        }),
      );
    }
    return counts;
  }

  private async withAdmissionLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.admissionChain;
    let release: () => void = () => {};
    this.admissionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
    }
  }

  private consumeLane(lane: string, key: string, limit: number, ttlMs: number): void {
    const decision = this.rateLimiter.consume(lane, key, limit, ttlMs);
    if (!decision.allowed) throw minecraftRateLimited(decision.retryAfterSeconds);
  }

  private consumeStepUpLanes(userId: string, sourceIp: string | undefined): void {
    this.consumeLane(
      'stepup:user',
      userId,
      MINECRAFT_RATE_LIMITS.stepUpUser.limit,
      MINECRAFT_RATE_LIMITS.stepUpUser.ttlMs,
    );
    this.consumeLane(
      'stepup:source',
      normalizeMinecraftSourceKey(sourceIp),
      MINECRAFT_RATE_LIMITS.stepUpSource.limit,
      MINECRAFT_RATE_LIMITS.stepUpSource.ttlMs,
    );
  }

  private async verifySession(
    rawRefreshToken: string | undefined,
    userId: string,
    accessExpiresAtMs: number | undefined,
  ): Promise<VerifiedFeatureSession> {
    if (
      typeof accessExpiresAtMs !== 'number' ||
      !Number.isFinite(accessExpiresAtMs) ||
      accessExpiresAtMs <= Date.now()
    ) {
      throw minecraftSessionInvalid();
    }
    let verified: { refreshRowId: string; refreshExp: number };
    try {
      verified = await this.refreshSessionVerifier.verify(rawRefreshToken, userId);
    } catch (error) {
      if (error instanceof ConsoleSessionInvalidError) throw minecraftSessionInvalid();
      if (error instanceof ConsoleStreamStateUnavailableError) throw minecraftUnavailable();
      throw minecraftUnavailable();
    }
    if (verified.refreshExp <= Date.now()) throw minecraftSessionInvalid();
    return {
      refreshRowId: verified.refreshRowId,
      refreshExp: verified.refreshExp,
      accessExp: accessExpiresAtMs,
    };
  }

  private assertUsableUser(user: FeatureUser | null | undefined): asserts user is FeatureUser {
    if (user === null || user === undefined) throw minecraftSessionInvalid();
    if (user.status === 'PENDING') throw new ForbiddenException({ error: 'AccountPending' });
    if (user.status === 'BANNED') throw new ForbiddenException({ error: 'AccountBanned' });
    if (user.mustChangePassword) throw new ForbiddenException({ error: 'PasswordChangeRequired' });
  }

  private async loadUser(userId: string): Promise<FeatureUser | null> {
    return this.selectUser(this.db, userId, null);
  }

  private async selectUser(
    executor: Pick<DrizzleDB, 'select'> | MinecraftTx,
    userId: string,
    lock: 'update' | null,
  ): Promise<FeatureUser | null> {
    const query = executor
      .select(featureUserFields)
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const rows = lock === 'update' ? await query.for('update') : await query;
    return rows[0] ?? null;
  }

  private async loadLink(userId: string) {
    const [row] = await this.db
      .select({
        linkId: minecraftAccountLinks.linkId,
        provider: minecraftAccountLinks.provider,
        javaUuid: minecraftAccountLinks.javaUuid,
        javaName: minecraftAccountLinks.javaName,
        linkedAt: minecraftAccountLinks.linkedAt,
        verifiedAt: minecraftAccountLinks.verifiedAt,
      })
      .from(minecraftAccountLinks)
      .where(eq(minecraftAccountLinks.userId, userId))
      .limit(1);
    return row ?? null;
  }

  private toLinkDto(link: {
    readonly linkId: string;
    readonly provider: string;
    readonly javaUuid: string;
    readonly javaName: string;
    readonly linkedAt: Date;
    readonly verifiedAt: Date;
  }): MinecraftLinkDto {
    if (link.provider !== 'microsoft_java') throw minecraftUnavailable();
    return {
      linkId: link.linkId,
      provider: 'microsoft_java',
      uuid: link.javaUuid,
      name: link.javaName,
      linkedAt: link.linkedAt.toISOString(),
      verifiedAt: link.verifiedAt.toISOString(),
    };
  }

  private async setTransactionBounds(tx: MinecraftTx): Promise<void> {
    await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '1s'`);
  }

  private mapTransactionError(error: unknown): unknown {
    if (error instanceof HttpException) return error;
    const code = pgErrorCode(error);
    if (code === '23505') return minecraftLinkConflict();
    return minecraftUnavailable();
  }
}

export const MINECRAFT_TRANSIENT_TABLE_CAP = TRANSIENT_TABLE_CAP;
export const MINECRAFT_STEP_UP_GOOGLE_TTL_MS = STEP_UP_GOOGLE_TTL_MS;
