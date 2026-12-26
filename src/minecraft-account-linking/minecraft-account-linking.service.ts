/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening */
import crypto from 'node:crypto';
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
  minecraftLinkAttempts,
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
  type MinecraftAccountLinkingProviderConfig,
} from './minecraft-account-linking.config';
import {
  createMinecraftPkceVerifier,
  createMinecraftReceipt,
  createMinecraftState,
  createMinecraftStepUpNonce,
  MinecraftAttemptSealer,
  minecraftPkceChallenge,
  minecraftVerifierAad,
  sha256Hex,
} from './minecraft-account-linking.crypto';
import {
  minecraftAttemptNotFound,
  minecraftCallbackInvalid,
  minecraftConsentNotGranted,
  minecraftLinkChanged,
  minecraftLinkConflict,
  minecraftProfileUnavailable,
  minecraftRateLimited,
  minecraftSessionInvalid,
  minecraftStepUpRequired,
  minecraftUnavailable,
  minecraftValidation,
} from './minecraft-account-linking.errors';
import {
  type MinecraftConfirmRequest,
  type MinecraftGoogleChallengeRequest,
  type MinecraftPreviewRequest,
  type MinecraftStepUpProof,
  type MinecraftUnlinkRequest,
  totpPresenceMatches,
} from './minecraft-account-linking.proof';
import {
  buildMicrosoftAuthorizationUrl,
  exchangeMicrosoftCode,
  type MinecraftAttemptFailureCode,
  MinecraftProviderSlotLimiter,
  parseMinecraftCallbackQuery,
} from './minecraft-account-linking.provider';
import {
  MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND,
  type MinecraftProviderSend,
} from './minecraft-account-linking.provider-transport';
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
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const CLEANUP_BATCH_LIMIT = 128;
const TRANSIENT_TABLE_CAP = 128;
const PANEL_LANE_KEY = 'panel';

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

interface ClaimedAttempt {
  readonly attemptId: string;
  readonly userId: string;
  readonly refreshRowId: string;
  readonly stateDigest: string;
  readonly capturedLinkId: string | null;
  readonly sealedVerifier: string;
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

export interface MinecraftStartResponse {
  readonly attemptId: string;
  readonly authorizationUrl: string;
  readonly expiresAt: string;
}

export interface MinecraftPreviewResponse {
  readonly attemptId: string;
  readonly profile: { readonly uuid: string; readonly name: string };
  readonly verifiedAt: string;
  readonly expiresAt: string;
}

export interface MinecraftConfirmResponse {
  readonly link: MinecraftLinkDto;
}

export interface MinecraftCallbackResponse {
  readonly redirectUrl: string;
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
    private readonly attemptSealer: MinecraftAttemptSealer,
    private readonly providerSlots: MinecraftProviderSlotLimiter,
    @Inject(MINECRAFT_ACCOUNT_LINKING_PROVIDER_SEND)
    private readonly providerSend: MinecraftProviderSend,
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
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    const link = await this.dbRead(() => this.loadLink(userId));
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

  async start(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
  ): Promise<MinecraftStartResponse> {
    this.consumeLane(
      'start:user',
      userId,
      MINECRAFT_RATE_LIMITS.startUser.limit,
      MINECRAFT_RATE_LIMITS.startUser.ttlMs,
    );
    this.consumeLane(
      'start:panel',
      PANEL_LANE_KEY,
      MINECRAFT_RATE_LIMITS.startPanel.limit,
      MINECRAFT_RATE_LIMITS.startPanel.ttlMs,
    );
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    const provider = this.requireProvider();

    const nowMs = Date.now();
    const expiresAtMs = Math.min(nowMs + ATTEMPT_TTL_MS, session.accessExp, session.refreshExp);
    if (expiresAtMs <= nowMs) throw minecraftSessionInvalid();
    const expiresAt = new Date(expiresAtMs);

    const state = createMinecraftState();
    const stateDigest = sha256Hex(state);
    const verifier = createMinecraftPkceVerifier();
    const codeChallenge = minecraftPkceChallenge(verifier);
    const attemptId = crypto.randomUUID();
    const aad = minecraftVerifierAad({
      bootEpoch: this.bootEpoch,
      userId,
      attemptId,
      stateDigest,
    });
    const sealedVerifier = this.attemptSealer.seal(verifier, aad);

    await this.withAdmissionLock(async () => {
      await this.dbRead(() => this.cleanupExpiredBounded());
      try {
        await this.db.transaction(async (tx) => {
          await this.setTransactionBounds(tx);
          const lockedUser = await this.selectUser(tx, userId, 'update');
          this.assertUsableUser(lockedUser);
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
          // Deliberate start supersedes the previous attempt; cascade retires
          // any confirm step-up bound to that attempt.
          await tx.delete(minecraftLinkAttempts).where(eq(minecraftLinkAttempts.userId, userId));
          const counts = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(minecraftLinkAttempts);
          const count = counts[0]?.count ?? 0;
          if (count >= TRANSIENT_TABLE_CAP) throw minecraftRateLimited(60);
          const [currentLink] = await tx
            .select({ linkId: minecraftAccountLinks.linkId })
            .from(minecraftAccountLinks)
            .where(eq(minecraftAccountLinks.userId, userId))
            .limit(1)
            .for('update');
          await tx.insert(minecraftLinkAttempts).values({
            userId,
            attemptId,
            refreshRowId: session.refreshRowId,
            bootEpoch: this.bootEpoch,
            capturedLinkId: currentLink?.linkId ?? null,
            stateDigest,
            sealedVerifier,
            state: 'AWAITING_PROVIDER',
            accessExpiresAt: new Date(session.accessExp),
            refreshExpiresAt: new Date(session.refreshExp),
            expiresAt,
          });
        });
      } catch (error) {
        throw this.mapTransactionError(error);
      }
    });

    return {
      attemptId,
      authorizationUrl: buildMicrosoftAuthorizationUrl(provider, { state, codeChallenge }),
      expiresAt: expiresAt.toISOString(),
    };
  }

  async callback(
    rawQuery: string,
    sourceIp: string | undefined,
  ): Promise<MinecraftCallbackResponse> {
    this.consumeLane(
      'callback:source',
      normalizeMinecraftSourceKey(sourceIp),
      MINECRAFT_RATE_LIMITS.callbackSource.limit,
      MINECRAFT_RATE_LIMITS.callbackSource.ttlMs,
    );
    this.consumeLane(
      'callback:panel',
      PANEL_LANE_KEY,
      MINECRAFT_RATE_LIMITS.callbackPanel.limit,
      MINECRAFT_RATE_LIMITS.callbackPanel.ttlMs,
    );
    const provider = this.requireProvider();
    const parsed = parseMinecraftCallbackQuery(rawQuery);
    if (!parsed.ok) throw minecraftCallbackInvalid();
    const stateDigest = sha256Hex(parsed.state);

    const attemptLookup = await this.dbRead(async () => {
      const [row] = await this.db
        .select({
          userId: minecraftLinkAttempts.userId,
          attemptId: minecraftLinkAttempts.attemptId,
          refreshRowId: minecraftLinkAttempts.refreshRowId,
        })
        .from(minecraftLinkAttempts)
        .where(eq(minecraftLinkAttempts.stateDigest, stateDigest))
        .limit(1);
      return row ?? null;
    });
    if (attemptLookup === null) throw minecraftCallbackInvalid();

    let slotAcquired = false;
    if (parsed.kind === 'code') {
      if (!this.providerSlots.tryAcquire(attemptLookup.userId)) {
        throw minecraftRateLimited(1);
      }
      slotAcquired = true;
    }

    try {
      const claimed = await this.claimCallbackAttempt(attemptLookup, stateDigest);
      if (parsed.kind === 'error') {
        const failureCode: MinecraftAttemptFailureCode =
          parsed.providerError === 'access_denied' ||
          parsed.providerError === 'consent_required' ||
          parsed.providerError === 'interaction_required'
            ? 'CONSENT_DENIED'
            : 'PROVIDER_REJECTED';
        return await this.finalizeCallback(provider, claimed, { kind: 'failed', failureCode });
      }

      const aad = minecraftVerifierAad({
        bootEpoch: this.bootEpoch,
        userId: claimed.userId,
        attemptId: claimed.attemptId,
        stateDigest: claimed.stateDigest,
      });
      const verifier = this.attemptSealer.open(claimed.sealedVerifier, aad);
      if (verifier === null) throw minecraftCallbackInvalid();
      const exchange = await exchangeMicrosoftCode({
        provider,
        code: parsed.code,
        codeVerifier: verifier,
        send: this.providerSend,
        logger: this.logger,
      });
      return await this.finalizeCallback(provider, claimed, exchange);
    } catch (error) {
      throw this.mapTransactionError(error);
    } finally {
      if (slotAcquired) this.providerSlots.release(attemptLookup.userId);
    }
  }

  async preview(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    request: MinecraftPreviewRequest,
  ): Promise<MinecraftPreviewResponse> {
    this.consumeLane(
      'read:user',
      userId,
      MINECRAFT_RATE_LIMITS.readUser.limit,
      MINECRAFT_RATE_LIMITS.readUser.ttlMs,
    );
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    this.requireProvider();

    const receiptDigest = sha256Hex(request.receipt);
    const attempt = await this.dbRead(async () => {
      const [row] = await this.db
        .select()
        .from(minecraftLinkAttempts)
        .where(
          and(
            eq(minecraftLinkAttempts.userId, userId),
            eq(minecraftLinkAttempts.receiptDigest, receiptDigest),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    if (
      attempt === null ||
      attempt.refreshRowId !== session.refreshRowId ||
      attempt.bootEpoch !== this.bootEpoch ||
      attempt.expiresAt.getTime() <= Date.now()
    ) {
      throw minecraftAttemptNotFound();
    }
    if (attempt.state === 'FAILED') {
      throw this.failureCodeToException(attempt.failureCode);
    }
    if (
      attempt.state !== 'PROVED' ||
      attempt.stagedJavaUuid === null ||
      attempt.stagedJavaName === null ||
      attempt.verifiedAt === null
    ) {
      throw minecraftAttemptNotFound();
    }
    const link = await this.dbRead(() => this.loadLink(userId));
    if ((link?.linkId ?? null) !== attempt.capturedLinkId) throw minecraftLinkChanged();
    return {
      attemptId: attempt.attemptId,
      profile: { uuid: attempt.stagedJavaUuid, name: attempt.stagedJavaName },
      verifiedAt: attempt.verifiedAt.toISOString(),
      expiresAt: attempt.expiresAt.toISOString(),
    };
  }

  async confirm(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    sourceIp: string | undefined,
    request: MinecraftConfirmRequest,
  ): Promise<MinecraftConfirmResponse> {
    this.consumeStepUpLanes(userId, sourceIp);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    this.requireProvider();
    if (!totpPresenceMatches(request.proof, user.totpEnabled)) throw minecraftValidation();

    const receiptDigest = sha256Hex(request.receipt);
    const attempt = await this.dbRead(async () => {
      const [row] = await this.db
        .select()
        .from(minecraftLinkAttempts)
        .where(
          and(
            eq(minecraftLinkAttempts.userId, userId),
            eq(minecraftLinkAttempts.attemptId, request.attemptId),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    if (
      attempt === null ||
      attempt.state !== 'PROVED' ||
      attempt.receiptDigest !== receiptDigest ||
      attempt.refreshRowId !== session.refreshRowId ||
      attempt.bootEpoch !== this.bootEpoch ||
      attempt.expiresAt.getTime() <= Date.now() ||
      attempt.stagedJavaUuid === null ||
      attempt.stagedJavaName === null ||
      attempt.verifiedAt === null
    ) {
      throw minecraftAttemptNotFound();
    }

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
      const stepup = await this.dbRead(async () => {
        const [row] = await this.db
          .select()
          .from(minecraftLinkStepups)
          .where(eq(minecraftLinkStepups.userId, userId))
          .limit(1);
        return row ?? null;
      });
      if (
        stepup === null ||
        stepup.action !== 'confirm' ||
        stepup.attemptId !== attempt.attemptId ||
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

        const [lockedAttempt] = await tx
          .select()
          .from(minecraftLinkAttempts)
          .where(
            and(
              eq(minecraftLinkAttempts.userId, userId),
              eq(minecraftLinkAttempts.attemptId, request.attemptId),
              sql`${minecraftLinkAttempts.expiresAt} > now()`,
            ),
          )
          .limit(1)
          .for('update');
        if (
          lockedAttempt === undefined ||
          lockedAttempt.state !== 'PROVED' ||
          lockedAttempt.receiptDigest !== receiptDigest ||
          lockedAttempt.refreshRowId !== session.refreshRowId ||
          lockedAttempt.bootEpoch !== this.bootEpoch ||
          lockedAttempt.stagedJavaUuid === null ||
          lockedAttempt.stagedJavaName === null ||
          lockedAttempt.verifiedAt === null
        ) {
          throw minecraftAttemptNotFound();
        }

        if (googleDigest !== null) {
          const consumed = await tx
            .delete(minecraftLinkStepups)
            .where(
              and(
                eq(minecraftLinkStepups.userId, userId),
                eq(minecraftLinkStepups.nonceDigest, googleDigest),
                eq(minecraftLinkStepups.action, 'confirm'),
                eq(minecraftLinkStepups.attemptId, request.attemptId),
                eq(minecraftLinkStepups.refreshRowId, session.refreshRowId),
                eq(minecraftLinkStepups.bootEpoch, this.bootEpoch),
                sql`${minecraftLinkStepups.expiresAt} > now()`,
              ),
            )
            .returning({ userId: minecraftLinkStepups.userId });
          if (consumed.length !== 1) throw minecraftStepUpRequired();
        }

        const [currentLink] = await tx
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
          .limit(1)
          .for('update');
        const currentLinkId = currentLink?.linkId ?? null;
        if (currentLinkId !== lockedAttempt.capturedLinkId) throw minecraftLinkChanged();

        const stagedUuid = lockedAttempt.stagedJavaUuid;
        const compactUuid = stagedUuid.replaceAll('-', '').toLowerCase();
        const legacyRows = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              sql`${users.id} <> ${userId}`,
              sql`${users.minecraftUUID} IS NOT NULL`,
              sql`${users.minecraftUUID} ~* '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$'`,
              sql`lower(replace(${users.minecraftUUID}, '-', '')) = ${compactUuid}`,
            ),
          )
          .limit(1);
        if (legacyRows.length > 0) throw minecraftLinkConflict();

        const proofVerifiedAt = lockedAttempt.verifiedAt;
        let linkRow: {
          readonly linkId: string;
          readonly provider: string;
          readonly javaUuid: string;
          readonly javaName: string;
          readonly linkedAt: Date;
          readonly verifiedAt: Date;
        };
        let auditAction: string;
        let changeKind: 'link' | 'reverify';
        let from: 'LINKED' | 'UNLINKED';
        let to: 'LINKED' | 'UNLINKED';
        if (currentLink !== undefined) {
          if (currentLink.javaUuid !== stagedUuid) throw minecraftLinkChanged();
          const [updated] = await tx
            .update(minecraftAccountLinks)
            .set({ javaName: lockedAttempt.stagedJavaName, verifiedAt: proofVerifiedAt })
            .where(
              and(
                eq(minecraftAccountLinks.userId, userId),
                eq(minecraftAccountLinks.linkId, currentLink.linkId),
              ),
            )
            .returning({
              linkId: minecraftAccountLinks.linkId,
              provider: minecraftAccountLinks.provider,
              javaUuid: minecraftAccountLinks.javaUuid,
              javaName: minecraftAccountLinks.javaName,
              linkedAt: minecraftAccountLinks.linkedAt,
              verifiedAt: minecraftAccountLinks.verifiedAt,
            });
          if (updated === undefined) throw minecraftLinkChanged();
          linkRow = updated;
          auditAction = AUDIT_ACTIONS.userMinecraftLinkReverify;
          changeKind = 'reverify';
          from = 'LINKED';
          to = 'LINKED';
        } else {
          const [inserted] = await tx
            .insert(minecraftAccountLinks)
            .values({
              userId,
              provider: 'microsoft_java',
              javaUuid: stagedUuid,
              javaName: lockedAttempt.stagedJavaName,
              linkedAt: proofVerifiedAt,
              verifiedAt: proofVerifiedAt,
            })
            .returning({
              linkId: minecraftAccountLinks.linkId,
              provider: minecraftAccountLinks.provider,
              javaUuid: minecraftAccountLinks.javaUuid,
              javaName: minecraftAccountLinks.javaName,
              linkedAt: minecraftAccountLinks.linkedAt,
              verifiedAt: minecraftAccountLinks.verifiedAt,
            });
          if (inserted === undefined) throw minecraftUnavailable();
          linkRow = inserted;
          auditAction = AUDIT_ACTIONS.userMinecraftLinkLink;
          changeKind = 'link';
          from = 'UNLINKED';
          to = 'LINKED';
        }

        const consumedAttempt = await tx
          .delete(minecraftLinkAttempts)
          .where(
            and(
              eq(minecraftLinkAttempts.userId, userId),
              eq(minecraftLinkAttempts.attemptId, request.attemptId),
              eq(minecraftLinkAttempts.state, 'PROVED'),
            ),
          )
          .returning({ attemptId: minecraftLinkAttempts.attemptId });
        if (consumedAttempt.length !== 1) throw minecraftAttemptNotFound();

        const metadata = { provider: 'microsoft_java', from, to, changeKind };
        await this.audit.record(
          {
            actor: userActor(userId),
            action: auditAction,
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
        return { link: this.toLinkDto(linkRow) };
      });
    } catch (error) {
      throw this.mapTransactionError(error);
    }
  }

  async createGoogleStepUp(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    sourceIp: string | undefined,
    request: MinecraftGoogleChallengeRequest,
  ): Promise<MinecraftGoogleChallengeResponse> {
    // With provider intake off the confirm arm fails closed before step-up,
    // DB or transport work after its bounded shape discrimination.
    if (request.action === 'confirm' && !this.boot.providerEnabled) throw minecraftUnavailable();
    this.consumeStepUpLanes(userId, sourceIp);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    if (user.passwordHash !== null || user.googleId === null) {
      throw minecraftStepUpRequired();
    }
    if (!this.googleTokenService.isConfigured()) throw minecraftUnavailable();

    let attemptId: string | null = null;
    let linkId: string | null = null;
    if (request.action === 'confirm') {
      this.requireProvider();
      const receiptDigest = sha256Hex(request.receipt);
      const attempt = await this.dbRead(async () => {
        const [row] = await this.db
          .select()
          .from(minecraftLinkAttempts)
          .where(
            and(
              eq(minecraftLinkAttempts.userId, userId),
              eq(minecraftLinkAttempts.attemptId, request.attemptId),
            ),
          )
          .limit(1);
        return row ?? null;
      });
      if (
        attempt === null ||
        attempt.state !== 'PROVED' ||
        attempt.receiptDigest !== receiptDigest ||
        attempt.refreshRowId !== session.refreshRowId ||
        attempt.bootEpoch !== this.bootEpoch ||
        attempt.expiresAt.getTime() <= Date.now()
      ) {
        throw minecraftAttemptNotFound();
      }
      attemptId = attempt.attemptId;
    } else {
      const link = await this.dbRead(() => this.loadLink(userId));
      if (link === null || link.linkId !== request.expectedLinkId) throw minecraftLinkChanged();
      linkId = link.linkId;
    }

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
      await this.dbRead(() => this.cleanupExpiredBounded());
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
          if (request.action === 'confirm') {
            const [lockedAttempt] = await tx
              .select({
                attemptId: minecraftLinkAttempts.attemptId,
                state: minecraftLinkAttempts.state,
                receiptDigest: minecraftLinkAttempts.receiptDigest,
                refreshRowId: minecraftLinkAttempts.refreshRowId,
                bootEpoch: minecraftLinkAttempts.bootEpoch,
              })
              .from(minecraftLinkAttempts)
              .where(
                and(
                  eq(minecraftLinkAttempts.userId, userId),
                  eq(minecraftLinkAttempts.attemptId, request.attemptId),
                  sql`${minecraftLinkAttempts.expiresAt} > now()`,
                ),
              )
              .limit(1)
              .for('update');
            if (
              lockedAttempt === undefined ||
              lockedAttempt.state !== 'PROVED' ||
              lockedAttempt.receiptDigest !== sha256Hex(request.receipt) ||
              lockedAttempt.refreshRowId !== session.refreshRowId ||
              lockedAttempt.bootEpoch !== this.bootEpoch
            ) {
              throw minecraftAttemptNotFound();
            }
          } else {
            const [lockedLink] = await tx
              .select({ linkId: minecraftAccountLinks.linkId })
              .from(minecraftAccountLinks)
              .where(eq(minecraftAccountLinks.userId, userId))
              .limit(1)
              .for('update');
            if (lockedLink === undefined || lockedLink.linkId !== request.expectedLinkId) {
              throw minecraftLinkChanged();
            }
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
            action: request.action,
            attemptId,
            linkId,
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
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    const link = await this.dbRead(() => this.loadLink(userId));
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
      const stepup = await this.dbRead(async () => {
        const [row] = await this.db
          .select()
          .from(minecraftLinkStepups)
          .where(eq(minecraftLinkStepups.userId, userId))
          .limit(1);
        return row ?? null;
      });
      if (
        stepup === null ||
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
        // Successful unlink retires pending proof material for the user.
        await tx.delete(minecraftLinkAttempts).where(eq(minecraftLinkAttempts.userId, userId));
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

  private async claimCallbackAttempt(
    attemptLookup: {
      readonly userId: string;
      readonly attemptId: string;
      readonly refreshRowId: string;
    },
    stateDigest: string,
  ): Promise<ClaimedAttempt> {
    try {
      return await this.db.transaction(async (tx) => {
        await this.setTransactionBounds(tx);
        const lockedUser = await this.selectUser(tx, attemptLookup.userId, 'update');
        this.assertCallbackUser(lockedUser);
        const [refreshRow] = await tx
          .select({ id: refreshTokens.id })
          .from(refreshTokens)
          .where(
            and(
              eq(refreshTokens.id, attemptLookup.refreshRowId),
              eq(refreshTokens.userId, attemptLookup.userId),
              sql`${refreshTokens.expiresAt} > now()`,
            ),
          )
          .limit(1)
          .for('share');
        if (refreshRow === undefined) throw minecraftCallbackInvalid();
        const [attempt] = await tx
          .select()
          .from(minecraftLinkAttempts)
          .where(
            and(
              eq(minecraftLinkAttempts.userId, attemptLookup.userId),
              eq(minecraftLinkAttempts.attemptId, attemptLookup.attemptId),
              sql`${minecraftLinkAttempts.expiresAt} > now()`,
            ),
          )
          .limit(1)
          .for('update');
        if (
          attempt === undefined ||
          attempt.state !== 'AWAITING_PROVIDER' ||
          attempt.stateDigest !== stateDigest ||
          attempt.bootEpoch !== this.bootEpoch ||
          attempt.refreshRowId !== attemptLookup.refreshRowId ||
          attempt.sealedVerifier === null
        ) {
          throw minecraftCallbackInvalid();
        }
        const updated = await tx
          .update(minecraftLinkAttempts)
          .set({ state: 'EXCHANGING', sealedVerifier: null, updatedAt: new Date() })
          .where(
            and(
              eq(minecraftLinkAttempts.userId, attemptLookup.userId),
              eq(minecraftLinkAttempts.attemptId, attemptLookup.attemptId),
              eq(minecraftLinkAttempts.state, 'AWAITING_PROVIDER'),
            ),
          )
          .returning({ attemptId: minecraftLinkAttempts.attemptId });
        if (updated.length !== 1) throw minecraftCallbackInvalid();
        return {
          attemptId: attempt.attemptId,
          userId: attempt.userId,
          refreshRowId: attempt.refreshRowId,
          stateDigest: attempt.stateDigest,
          capturedLinkId: attempt.capturedLinkId,
          sealedVerifier: attempt.sealedVerifier,
        };
      });
    } catch (error) {
      throw this.mapTransactionError(error);
    }
  }

  private async finalizeCallback(
    provider: MinecraftAccountLinkingProviderConfig,
    claimed: ClaimedAttempt,
    outcome:
      | { readonly kind: 'proved'; readonly javaUuid: string; readonly javaName: string }
      | { readonly kind: 'failed'; readonly failureCode: MinecraftAttemptFailureCode },
  ): Promise<MinecraftCallbackResponse> {
    const finalized = await (async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.setTransactionBounds(tx);
          const lockedUser = await this.selectUser(tx, claimed.userId, 'update');
          this.assertCallbackUser(lockedUser);
          const [refreshRow] = await tx
            .select({ id: refreshTokens.id })
            .from(refreshTokens)
            .where(
              and(
                eq(refreshTokens.id, claimed.refreshRowId),
                eq(refreshTokens.userId, claimed.userId),
                sql`${refreshTokens.expiresAt} > now()`,
              ),
            )
            .limit(1)
            .for('share');
          if (refreshRow === undefined) throw minecraftCallbackInvalid();
          const [attempt] = await tx
            .select()
            .from(minecraftLinkAttempts)
            .where(
              and(
                eq(minecraftLinkAttempts.userId, claimed.userId),
                eq(minecraftLinkAttempts.attemptId, claimed.attemptId),
                sql`${minecraftLinkAttempts.expiresAt} > now()`,
              ),
            )
            .limit(1)
            .for('update');
          if (
            attempt === undefined ||
            attempt.state !== 'EXCHANGING' ||
            attempt.stateDigest !== claimed.stateDigest ||
            attempt.bootEpoch !== this.bootEpoch ||
            attempt.refreshRowId !== claimed.refreshRowId ||
            attempt.sealedVerifier !== null
          ) {
            throw minecraftCallbackInvalid();
          }
          const [currentLink] = await tx
            .select({ linkId: minecraftAccountLinks.linkId })
            .from(minecraftAccountLinks)
            .where(eq(minecraftAccountLinks.userId, claimed.userId))
            .limit(1)
            .for('update');
          const currentLinkId = currentLink?.linkId ?? null;
          let failureCode: MinecraftAttemptFailureCode | null =
            outcome.kind === 'failed' ? outcome.failureCode : null;
          let stagedUuid: string | null = null;
          let stagedName: string | null = null;
          if (outcome.kind === 'proved') {
            if (currentLinkId !== claimed.capturedLinkId) {
              failureCode = 'LINK_CHANGED';
            } else {
              stagedUuid = outcome.javaUuid;
              stagedName = outcome.javaName;
            }
          }
          const receipt = createMinecraftReceipt();
          const receiptDigest = sha256Hex(receipt);
          let updated: Array<{ attemptId: string }>;
          if (failureCode === null && stagedUuid !== null && stagedName !== null) {
            updated = await tx
              .update(minecraftLinkAttempts)
              .set({
                state: 'PROVED',
                stagedJavaUuid: stagedUuid,
                stagedJavaName: stagedName,
                verifiedAt: new Date(),
                receiptDigest,
                sealedVerifier: null,
                failureCode: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(minecraftLinkAttempts.userId, claimed.userId),
                  eq(minecraftLinkAttempts.attemptId, claimed.attemptId),
                  eq(minecraftLinkAttempts.state, 'EXCHANGING'),
                ),
              )
              .returning({ attemptId: minecraftLinkAttempts.attemptId });
          } else {
            updated = await tx
              .update(minecraftLinkAttempts)
              .set({
                state: 'FAILED',
                failureCode: failureCode ?? 'PROVIDER_UNAVAILABLE',
                receiptDigest,
                sealedVerifier: null,
                stagedJavaUuid: null,
                stagedJavaName: null,
                verifiedAt: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(minecraftLinkAttempts.userId, claimed.userId),
                  eq(minecraftLinkAttempts.attemptId, claimed.attemptId),
                  eq(minecraftLinkAttempts.state, 'EXCHANGING'),
                ),
              )
              .returning({ attemptId: minecraftLinkAttempts.attemptId });
          }
          if (updated.length !== 1) throw minecraftCallbackInvalid();
          return { receipt, failureCode };
        });
      } catch (error) {
        throw this.mapTransactionError(error);
      }
    })();

    if (finalized.failureCode !== null) {
      try {
        await this.audit.record({
          actor: userActor(claimed.userId),
          action: AUDIT_ACTIONS.userMinecraftLinkAttempt,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: claimed.userId,
          outcome: 'FAILURE',
          metadata: { provider: 'microsoft_java', reason: finalized.failureCode },
        });
      } catch {
        // Best-effort attempt failure evidence; never affects the callback result.
      }
    }
    return { redirectUrl: `${provider.landingUri}#receipt=${finalized.receipt}` };
  }

  private failureCodeToException(code: string | null): HttpException {
    switch (code) {
      case 'CONSENT_DENIED':
        return minecraftConsentNotGranted();
      case 'PROFILE_UNAVAILABLE':
        return minecraftProfileUnavailable();
      case 'LINK_CHANGED':
        return minecraftLinkChanged();
      default:
        return minecraftUnavailable();
    }
  }

  private requireProvider(): MinecraftAccountLinkingProviderConfig {
    if (!this.boot.providerEnabled || this.boot.provider === null) throw minecraftUnavailable();
    return this.boot.provider;
  }

  private async dbRead<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw this.mapTransactionError(error);
    }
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

  private assertCallbackUser(user: FeatureUser | null | undefined): asserts user is FeatureUser {
    if (
      user === null ||
      user === undefined ||
      user.status !== 'ACTIVE' ||
      user.mustChangePassword
    ) {
      throw minecraftCallbackInvalid();
    }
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
