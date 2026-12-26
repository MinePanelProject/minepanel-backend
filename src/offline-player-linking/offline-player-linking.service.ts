/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening */
import crypto from 'node:crypto';
import { ForbiddenException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, exists, inArray, ne, or, type SQL, sql } from 'drizzle-orm';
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
  type EventMetadata,
  offlinePlayerLinkIntents,
  offlinePlayerLinks,
  refreshTokens,
  serverAccess,
  servers,
  type UserStatus,
  users,
} from 'src/db/schema';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import { SystemEventsService } from 'src/system-events/system-events.service';
import {
  OFFLINE_PLAYER_LINKING_BOOT_EPOCH,
  OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
  OFFLINE_PLAYER_LINKING_MAX_INTENTS,
  OFFLINE_PLAYER_LINKING_MAX_LINKS,
  type OfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking.config';
import { createOfflineStepUpNonce, sha256Hex } from './offline-player-linking.crypto';
import {
  offlineLinkChanged,
  offlineLinkConflict,
  offlineLinkLimit,
  offlineLinkNotFound,
  offlineLinkUnavailable,
  offlineRateLimited,
  offlineSessionInvalid,
  offlineStateUnavailable,
  offlineStepUpRequired,
  offlineValidation,
} from './offline-player-linking.errors';
import { offlinePlayerUuid } from './offline-player-linking.identity';
import type { OfflineConfirmRequest, OfflinePrepareRequest } from './offline-player-linking.proof';
import { OFFLINE_RATE_LIMITS, OfflinePlayerRateLimiter } from './offline-player-linking.rate-limit';
import { OfflineStepUpVerifier } from './offline-player-linking.step-up';

const INTENT_TTL_MS = 2 * 60 * 1000;
const CLEANUP_BATCH_LIMIT = 128;
const ELIGIBLE_PROVIDER = 'VANILLA';
const ELIGIBLE_VERSION = '1.21.1';
const LINK_KIND = 'offline_self_asserted' as const;
const PROBE_STEP_UP_DENIED = 'step_up_denied';
const PROBE_RESERVATION_CONFLICT = 'reservation_conflict';

type OfflineTx = Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];
type Executor = Pick<DrizzleDB, 'select'> | OfflineTx;

interface FeatureUser {
  readonly id: string;
  readonly role: string;
  readonly status: UserStatus;
  readonly mustChangePassword: boolean;
  readonly passwordHash: string | null;
  readonly googleId: string | null;
  readonly totpEnabled: boolean;
  readonly totpSecret: string | null;
}

const featureUserFields = {
  id: users.id,
  role: users.role,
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

interface ServerView {
  readonly id: string;
  readonly provider: string;
  readonly version: string;
  readonly onlineMode: boolean;
  readonly status: string;
  readonly accessType: string;
}

const serverViewFields = {
  id: servers.id,
  provider: servers.provider,
  version: servers.version,
  onlineMode: servers.onlineMode,
  status: servers.status,
  accessType: servers.accessType,
} as const;

interface OwnedLinkRow {
  readonly linkId: string;
  readonly serverId: string;
  readonly name: string;
  readonly offlineUuid: string;
  readonly recordedAt: Date;
}

export interface OfflineLinkClaim {
  readonly linkId: string;
  readonly serverId: string | null;
  readonly kind: 'offline_self_asserted';
  readonly name: string;
  readonly offlineUuid: string;
  readonly recordedAt: string;
}

export interface OfflinePrepareProposed {
  readonly serverId: string;
  readonly name: string;
  readonly offlineUuid: string;
  readonly kind: 'offline_self_asserted';
}

export interface OfflinePrepareStepUp {
  readonly kind: 'password' | 'google';
  readonly totpRequired: boolean;
  readonly nonce?: string;
}

export interface OfflinePrepareResponse {
  readonly intentId: string;
  readonly action: 'link' | 'rename' | 'unlink';
  readonly current: OfflineLinkClaim | null;
  readonly proposed: OfflinePrepareProposed | null;
  readonly expiresAt: string;
  readonly stepUp: OfflinePrepareStepUp;
}

export interface OfflineConfirmResponse {
  readonly link: OfflineLinkClaim;
}

export interface OfflineStatusResponse {
  readonly links: OfflineLinkClaim[];
  readonly claimableServerIds: string[];
  readonly stepUp: 'password' | 'google' | 'unavailable';
  readonly totpRequired: boolean;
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
export class OfflinePlayerLinkingService {
  private readonly logger = new Logger(OfflinePlayerLinkingService.name);
  private admissionChain: Promise<void> = Promise.resolve();
  private readonly probeCounters = new Map<string, number>();

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
    private readonly refreshSessionVerifier: RefreshSessionVerifier,
    private readonly googleTokenService: GoogleTokenService,
    private readonly stepUpVerifier: OfflineStepUpVerifier,
    private readonly rateLimiter: OfflinePlayerRateLimiter,
    @Inject(OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT)
    private readonly boot: OfflinePlayerLinkingBootSnapshot,
    @Inject(OFFLINE_PLAYER_LINKING_BOOT_EPOCH) private readonly bootEpoch: bigint,
  ) {}

  async getStatus(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
  ): Promise<OfflineStatusResponse> {
    this.consumeUserLane('read:user', userId, OFFLINE_RATE_LIMITS.readUser);
    await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    const links = await this.dbRead(() => this.loadOwnClaims(user));
    const claimableServerIds = this.boot.claimsEnabled
      ? await this.dbRead(() => this.loadClaimableServerIds(user))
      : [];
    return {
      links,
      claimableServerIds,
      stepUp: this.resolveStepUpKind(user) ?? 'unavailable',
      totpRequired: user.totpEnabled,
    };
  }

  /** Coarse failed-probe counters only: no identity, target, factor or subtype labels. */
  probeCounts(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.probeCounters);
  }

  async prepare(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    request: OfflinePrepareRequest,
  ): Promise<OfflinePrepareResponse> {
    this.consumeUserLane('post:user', userId, OFFLINE_RATE_LIMITS.postUser);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    if (request.action !== 'unlink' && !this.boot.claimsEnabled) throw offlineLinkUnavailable();
    const stepUpKind = this.resolveStepUpKind(user);
    if (stepUpKind === null) throw offlineStepUpRequired();
    const nonce = stepUpKind === 'google' ? createOfflineStepUpNonce() : null;
    const nonceDigest = nonce === null ? null : sha256Hex(nonce);

    const stagedName = request.action === 'unlink' ? null : request.name;
    const stagedUuid = stagedName === null ? null : offlinePlayerUuid(stagedName);
    const expectedLinkId = request.action === 'link' ? null : request.linkId;

    const result = await this.withAdmissionLock(async () => {
      await this.dbRead(() => this.cleanupExpiredBounded());
      try {
        return await this.db.transaction(async (tx) => {
          await this.setTransactionBounds(tx);
          const lockedUser = await this.selectUser(tx, userId, 'update');
          this.assertUsableUser(lockedUser);
          if (this.resolveStepUpKind(lockedUser) !== stepUpKind) throw offlineStepUpRequired();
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
          if (refreshRow === undefined) throw offlineSessionInvalid();

          let targetServerId: string;
          let current: OfflineLinkClaim | null = null;

          if (request.action === 'link') {
            const server = await this.loadVisibleServer(tx, lockedUser, request.serverId);
            if (server === null) throw offlineLinkNotFound();
            if (!this.serverEligible(server)) throw offlineLinkUnavailable();
            targetServerId = server.id;
            const existing = await tx
              .select({ linkId: offlinePlayerLinks.linkId })
              .from(offlinePlayerLinks)
              .where(
                and(
                  eq(offlinePlayerLinks.userId, userId),
                  eq(offlinePlayerLinks.serverId, server.id),
                ),
              )
              .limit(1);
            if (existing.length > 0) throw offlineLinkChanged();
            const ownedCount = await this.countOwnLinks(tx, userId);
            if (ownedCount >= OFFLINE_PLAYER_LINKING_MAX_LINKS) throw offlineLinkLimit();
          } else {
            const owned = await this.loadOwnedLink(tx, userId, request.linkId);
            if (owned === undefined) throw offlineLinkNotFound();
            targetServerId = owned.serverId;
            if (request.action === 'rename') {
              const server = await this.loadVisibleServer(tx, lockedUser, owned.serverId);
              if (server === null) throw offlineLinkNotFound();
              if (!this.serverEligible(server)) throw offlineLinkUnavailable();
              if (owned.name === request.name) throw offlineLinkChanged();
              current = this.toClaim(owned, owned.serverId);
            } else {
              const server = await this.lockServerRow(tx, owned.serverId);
              if (server === undefined) throw offlineLinkNotFound();
              const visible = await this.serverVisibleForUser(tx, lockedUser, server);
              current = this.toClaim(owned, visible ? owned.serverId : null);
            }
          }

          // Deliberate prepare supersedes the user's prior intent.
          await tx
            .delete(offlinePlayerLinkIntents)
            .where(eq(offlinePlayerLinkIntents.userId, userId));
          const intentCount = await this.countIntents(tx);
          if (intentCount >= OFFLINE_PLAYER_LINKING_MAX_INTENTS) throw offlineRateLimited(60);

          const dbNowMs = await this.readDbNowMs(tx);
          const expiresAtMs = Math.min(
            dbNowMs + INTENT_TTL_MS,
            session.accessExp,
            session.refreshExp,
          );
          if (expiresAtMs <= dbNowMs) throw offlineSessionInvalid();
          const expiresAt = new Date(expiresAtMs);
          const intentId = crypto.randomUUID();
          await tx.insert(offlinePlayerLinkIntents).values({
            userId,
            intentId,
            refreshRowId: session.refreshRowId,
            serverId: targetServerId,
            bootEpoch: this.bootEpoch,
            action: request.action,
            expectedLinkId,
            name: stagedName,
            offlineUuid: stagedUuid,
            stepUpKind,
            nonceDigest,
            expiresAt,
          });
          return {
            intentId,
            expiresAt,
            current,
            proposed:
              stagedName === null || stagedUuid === null
                ? null
                : {
                    serverId: targetServerId,
                    name: stagedName,
                    offlineUuid: stagedUuid,
                    kind: LINK_KIND,
                  },
          };
        });
      } catch (error) {
        throw this.mapTransactionError(error);
      }
    });

    const stepUp: OfflinePrepareStepUp =
      nonce === null
        ? { kind: stepUpKind, totpRequired: user.totpEnabled }
        : { kind: stepUpKind, totpRequired: user.totpEnabled, nonce };
    return {
      intentId: result.intentId,
      action: request.action,
      current: result.current,
      proposed: result.proposed,
      expiresAt: result.expiresAt.toISOString(),
      stepUp,
    };
  }

  async confirm(
    userId: string,
    rawRefreshToken: string | undefined,
    accessExpiresAtMs: number | undefined,
    request: OfflineConfirmRequest,
  ): Promise<OfflineConfirmResponse | null> {
    this.consumeUserLane('post:user', userId, OFFLINE_RATE_LIMITS.postUser);
    const session = await this.verifySession(rawRefreshToken, userId, accessExpiresAtMs);
    const user = await this.dbRead(() => this.loadUser(userId));
    this.assertUsableUser(user);
    if (request.proof.totp !== undefined && !user.totpEnabled) throw offlineValidation();

    const intent = await this.dbRead(() => this.loadIntent(userId, request.intentId));
    if (
      intent === null ||
      intent.refreshRowId !== session.refreshRowId ||
      intent.bootEpoch !== this.bootEpoch ||
      intent.expiresAt.getTime() <= Date.now()
    ) {
      throw offlineLinkNotFound();
    }
    // The intent pins the proof kind. A request presenting another factor is a
    // wrong-factor failure (403 OfflinePlayerStepUpRequired); a live
    // password-first policy flip since prepare is a changed link state
    // (409 OfflinePlayerLinkChanged). Clients re-prepare in both cases.
    if (request.proof.kind !== intent.stepUpKind) throw offlineStepUpRequired();
    const livePolicy = this.resolveStepUpKind(user);
    if (livePolicy === null || livePolicy !== intent.stepUpKind) throw offlineLinkChanged();

    let passwordHashUsed: string | null = null;
    let googleSubject: string | null = null;
    if (intent.stepUpKind === 'password') {
      const proof = request.proof;
      if (proof.kind !== 'password' || user.passwordHash === null) throw offlineStepUpRequired();
      passwordHashUsed = user.passwordHash;
      const matches = await this.stepUpVerifier.verifyPassword(proof.password, passwordHashUsed);
      if (!matches) {
        this.recordProbe(PROBE_STEP_UP_DENIED);
        throw offlineStepUpRequired();
      }
    } else {
      const proof = request.proof;
      if (proof.kind !== 'google') throw offlineStepUpRequired();
      if (intent.nonceDigest === null || user.googleId === null) throw offlineStepUpRequired();
      if (!this.googleTokenService.isConfigured()) throw offlineStepUpRequired();
      if (!this.stepUpVerifier.tryAcquireGoogleSlot()) throw offlineRateLimited(1);
      let claims: { readonly sub?: unknown; readonly nonce?: unknown } | null = null;
      try {
        claims = await this.stepUpVerifier.verifyGoogleCredential(proof.credential);
      } finally {
        this.stepUpVerifier.releaseGoogleSlot();
      }
      if (claims === null || claims.sub !== user.googleId) {
        this.recordProbe(PROBE_STEP_UP_DENIED);
        throw offlineStepUpRequired();
      }
      if (typeof claims.nonce !== 'string' || sha256Hex(claims.nonce) !== intent.nonceDigest) {
        this.recordProbe(PROBE_STEP_UP_DENIED);
        throw offlineStepUpRequired();
      }
      googleSubject = user.googleId;
    }
    if (user.totpEnabled && !this.stepUpVerifier.verifyTotp(user, request.proof.totp)) {
      this.recordProbe(PROBE_STEP_UP_DENIED);
      throw offlineStepUpRequired();
    }

    try {
      return await this.db.transaction(async (tx) => {
        await this.setTransactionBounds(tx);
        const lockedUser = await this.selectUser(tx, userId, 'update');
        this.assertUsableUser(lockedUser);
        const lockedPolicy = this.resolveStepUpKind(lockedUser);
        if (lockedPolicy === null || lockedPolicy !== intent.stepUpKind) throw offlineLinkChanged();
        if (intent.stepUpKind === 'password') {
          if (lockedUser.passwordHash === null || lockedUser.passwordHash !== passwordHashUsed) {
            this.recordProbe(PROBE_STEP_UP_DENIED);
            throw offlineStepUpRequired();
          }
        } else if (
          lockedUser.passwordHash !== null ||
          lockedUser.googleId === null ||
          lockedUser.googleId !== googleSubject
        ) {
          this.recordProbe(PROBE_STEP_UP_DENIED);
          throw offlineStepUpRequired();
        }
        if (lockedUser.totpEnabled) {
          if (!this.stepUpVerifier.verifyTotp(lockedUser, request.proof.totp)) {
            this.recordProbe(PROBE_STEP_UP_DENIED);
            throw offlineStepUpRequired();
          }
        } else if (request.proof.totp !== undefined) {
          throw offlineValidation();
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
        if (refreshRow === undefined) throw offlineSessionInvalid();

        // Lock the staged target server (including unlink) to serialize with
        // parent deletion; a committed parent delete cascades the intent.
        const [server] = await tx
          .select(serverViewFields)
          .from(servers)
          .where(eq(servers.id, intent.serverId))
          .limit(1)
          .for('share');
        if (server === undefined) throw offlineLinkNotFound();

        if (intent.action !== 'unlink') {
          if (!(await this.serverVisibleForUser(tx, lockedUser, server)))
            throw offlineLinkNotFound();
          if (!this.serverEligible(server)) throw offlineLinkUnavailable();
        }

        // Consume the staged intent binding; no continuation after this point
        // uses caller-supplied action, target or name values.
        const [staged] = await tx
          .delete(offlinePlayerLinkIntents)
          .where(
            and(
              eq(offlinePlayerLinkIntents.userId, userId),
              eq(offlinePlayerLinkIntents.intentId, request.intentId),
              eq(offlinePlayerLinkIntents.bootEpoch, this.bootEpoch),
              sql`${offlinePlayerLinkIntents.expiresAt} > now()`,
            ),
          )
          .returning({
            action: offlinePlayerLinkIntents.action,
            serverId: offlinePlayerLinkIntents.serverId,
            expectedLinkId: offlinePlayerLinkIntents.expectedLinkId,
            name: offlinePlayerLinkIntents.name,
            offlineUuid: offlinePlayerLinkIntents.offlineUuid,
          });
        if (staged === undefined) throw offlineLinkNotFound();

        if (staged.action === 'link') {
          if (staged.name === null || staged.offlineUuid === null) throw offlineStateUnavailable();
          const existing = await tx
            .select({ linkId: offlinePlayerLinks.linkId })
            .from(offlinePlayerLinks)
            .where(
              and(
                eq(offlinePlayerLinks.userId, userId),
                eq(offlinePlayerLinks.serverId, server.id),
              ),
            )
            .limit(1);
          if (existing.length > 0) throw offlineLinkChanged();
          const ownedCount = await this.countOwnLinks(tx, userId);
          if (ownedCount >= OFFLINE_PLAYER_LINKING_MAX_LINKS) throw offlineLinkLimit();
          const [inserted] = await tx
            .insert(offlinePlayerLinks)
            .values({
              userId,
              serverId: server.id,
              kind: LINK_KIND,
              name: staged.name,
              offlineUuid: staged.offlineUuid,
            })
            .returning({
              linkId: offlinePlayerLinks.linkId,
              serverId: offlinePlayerLinks.serverId,
              name: offlinePlayerLinks.name,
              offlineUuid: offlinePlayerLinks.offlineUuid,
              recordedAt: offlinePlayerLinks.recordedAt,
            });
          if (inserted === undefined) throw offlineStateUnavailable();
          await this.recordMutation(tx, userId, AUDIT_ACTIONS.userOfflinePlayerLinkLink, {
            action: 'link',
            kind: LINK_KIND,
            serverId: server.id,
            from: 'UNLINKED',
            to: 'LINKED',
          });
          return { link: this.toClaim(inserted, server.id) };
        }

        if (staged.action === 'rename') {
          if (
            staged.expectedLinkId === null ||
            staged.name === null ||
            staged.offlineUuid === null
          ) {
            throw offlineStateUnavailable();
          }
          const owned = await this.loadOwnedLink(tx, userId, staged.expectedLinkId);
          if (owned === undefined || owned.serverId !== server.id) throw offlineLinkChanged();
          if (owned.name === staged.name) throw offlineLinkChanged();
          const deleted = await tx
            .delete(offlinePlayerLinks)
            .where(
              and(
                eq(offlinePlayerLinks.userId, userId),
                eq(offlinePlayerLinks.linkId, staged.expectedLinkId),
              ),
            )
            .returning({ linkId: offlinePlayerLinks.linkId });
          if (deleted.length !== 1) throw offlineLinkChanged();
          // Replace atomically; a foreign reservation unique violation aborts
          // the whole transaction (old row and intent restored, no evidence).
          const [inserted] = await tx
            .insert(offlinePlayerLinks)
            .values({
              userId,
              serverId: server.id,
              kind: LINK_KIND,
              name: staged.name,
              offlineUuid: staged.offlineUuid,
            })
            .returning({
              linkId: offlinePlayerLinks.linkId,
              serverId: offlinePlayerLinks.serverId,
              name: offlinePlayerLinks.name,
              offlineUuid: offlinePlayerLinks.offlineUuid,
              recordedAt: offlinePlayerLinks.recordedAt,
            });
          if (inserted === undefined) throw offlineStateUnavailable();
          await this.recordMutation(tx, userId, AUDIT_ACTIONS.userOfflinePlayerLinkRename, {
            action: 'rename',
            kind: LINK_KIND,
            serverId: server.id,
            from: 'LINKED',
            to: 'LINKED',
          });
          return { link: this.toClaim(inserted, server.id) };
        }

        if (staged.expectedLinkId === null) throw offlineStateUnavailable();
        const deleted = await tx
          .delete(offlinePlayerLinks)
          .where(
            and(
              eq(offlinePlayerLinks.userId, userId),
              eq(offlinePlayerLinks.linkId, staged.expectedLinkId),
              eq(offlinePlayerLinks.serverId, server.id),
            ),
          )
          .returning({ linkId: offlinePlayerLinks.linkId });
        if (deleted.length !== 1) throw offlineLinkChanged();
        await this.recordMutation(tx, userId, AUDIT_ACTIONS.userOfflinePlayerLinkUnlink, {
          action: 'unlink',
          kind: LINK_KIND,
          serverId: server.id,
          from: 'LINKED',
          to: 'UNLINKED',
        });
        return null;
      });
    } catch (error) {
      throw this.mapTransactionError(error);
    }
  }

  async cleanupExpiredBounded(): Promise<{ intents: number }> {
    const deleted = await this.db.execute(sql`
      DELETE FROM offline_player_link_intents
       WHERE ctid IN (
         SELECT ctid FROM offline_player_link_intents
          WHERE expires_at <= now() OR boot_epoch <> ${this.bootEpoch}
          ORDER BY expires_at
          LIMIT ${CLEANUP_BATCH_LIMIT}
       )
      RETURNING user_id
    `);
    const intents = resultCount(deleted);
    if (intents > 0) {
      this.logger.log(
        JSON.stringify({
          event: 'offline_player_link.cleanup',
          intents,
          stepUpDenied: this.probeCounters.get(PROBE_STEP_UP_DENIED) ?? 0,
          reservationConflicts: this.probeCounters.get(PROBE_RESERVATION_CONFLICT) ?? 0,
        }),
      );
    }
    return { intents };
  }

  private async recordMutation(
    tx: OfflineTx,
    userId: string,
    action: string,
    metadata: EventMetadata,
  ): Promise<void> {
    await this.audit.record(
      {
        actor: userActor(userId),
        action,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: userId,
        outcome: 'SUCCESS',
        metadata,
      },
      tx,
    );
    await this.systemEvents.emit(
      {
        type: SYSTEM_EVENT_TYPES.userOfflinePlayerLinkChanged,
        actor: userActor(userId),
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: userId,
        payload: metadata,
      },
      tx,
    );
  }

  private async loadIntent(userId: string, intentId: string) {
    const [row] = await this.db
      .select()
      .from(offlinePlayerLinkIntents)
      .where(
        and(
          eq(offlinePlayerLinkIntents.userId, userId),
          eq(offlinePlayerLinkIntents.intentId, intentId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private async loadOwnedLink(
    executor: Executor,
    userId: string,
    linkId: string,
  ): Promise<OwnedLinkRow | undefined> {
    const [row] = await executor
      .select({
        linkId: offlinePlayerLinks.linkId,
        serverId: offlinePlayerLinks.serverId,
        name: offlinePlayerLinks.name,
        offlineUuid: offlinePlayerLinks.offlineUuid,
        recordedAt: offlinePlayerLinks.recordedAt,
      })
      .from(offlinePlayerLinks)
      .where(and(eq(offlinePlayerLinks.userId, userId), eq(offlinePlayerLinks.linkId, linkId)))
      .limit(1);
    return row;
  }

  private async countOwnLinks(executor: Executor, userId: string): Promise<number> {
    const rows = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(offlinePlayerLinks)
      .where(eq(offlinePlayerLinks.userId, userId));
    return rows[0]?.count ?? 0;
  }

  private async countIntents(executor: Executor): Promise<number> {
    const rows = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(offlinePlayerLinkIntents);
    return rows[0]?.count ?? 0;
  }

  private visibilityPredicate(principal: FeatureUser, executor: Executor): SQL {
    const notCreating = ne(servers.status, 'CREATING');
    if (principal.role === 'ADMIN') return notCreating;
    const approvedAccess = executor
      .select()
      .from(serverAccess)
      .where(
        and(
          eq(serverAccess.userId, principal.id),
          eq(serverAccess.serverId, servers.id),
          eq(serverAccess.status, 'APPROVED'),
        ),
      );
    // SAFETY: Drizzle's and() contract receives non-empty predicates, so its SQL result is defined.
    return and(notCreating, or(eq(servers.accessType, 'OPEN'), exists(approvedAccess))) as SQL;
  }

  private async loadVisibleServer(
    tx: OfflineTx,
    principal: FeatureUser,
    serverId: string,
  ): Promise<ServerView | null> {
    const [row] = await tx
      .select(serverViewFields)
      .from(servers)
      .where(and(eq(servers.id, serverId), this.visibilityPredicate(principal, tx)))
      .limit(1)
      .for('share');
    if (row === undefined) return null;
    if (principal.role !== 'ADMIN' && row.accessType !== 'OPEN') {
      const [accessRow] = await tx
        .select({ id: serverAccess.id })
        .from(serverAccess)
        .where(
          and(
            eq(serverAccess.userId, principal.id),
            eq(serverAccess.serverId, serverId),
            eq(serverAccess.status, 'APPROVED'),
          ),
        )
        .limit(1)
        .for('share');
      if (accessRow === undefined) return null;
    }
    return row;
  }

  private async lockServerRow(tx: OfflineTx, serverId: string): Promise<ServerView | undefined> {
    const [row] = await tx
      .select(serverViewFields)
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1)
      .for('share');
    return row;
  }

  private async serverVisibleForUser(
    tx: OfflineTx,
    principal: FeatureUser,
    server: ServerView,
  ): Promise<boolean> {
    if (server.status === 'CREATING') return false;
    if (principal.role === 'ADMIN') return true;
    if (server.accessType === 'OPEN') return true;
    const [accessRow] = await tx
      .select({ id: serverAccess.id })
      .from(serverAccess)
      .where(
        and(
          eq(serverAccess.userId, principal.id),
          eq(serverAccess.serverId, server.id),
          eq(serverAccess.status, 'APPROVED'),
        ),
      )
      .limit(1)
      .for('share');
    return accessRow !== undefined;
  }

  private serverEligible(server: ServerView): boolean {
    if (!this.boot.serverIds.includes(server.id)) return false;
    if (server.provider !== ELIGIBLE_PROVIDER) return false;
    if (server.version !== ELIGIBLE_VERSION) return false;
    if (server.onlineMode !== false) return false;
    return server.status === 'RUNNING' || server.status === 'STOPPED';
  }

  private async loadOwnClaims(principal: FeatureUser): Promise<OfflineLinkClaim[]> {
    const rows = await this.db
      .select({
        linkId: offlinePlayerLinks.linkId,
        serverId: offlinePlayerLinks.serverId,
        name: offlinePlayerLinks.name,
        offlineUuid: offlinePlayerLinks.offlineUuid,
        recordedAt: offlinePlayerLinks.recordedAt,
      })
      .from(offlinePlayerLinks)
      .where(eq(offlinePlayerLinks.userId, principal.id))
      .orderBy(asc(offlinePlayerLinks.linkId))
      .limit(OFFLINE_PLAYER_LINKING_MAX_LINKS);
    if (rows.length === 0) return [];
    const serverIds = rows.map((row) => row.serverId);
    const visibleRows = await this.db
      .select({ id: servers.id })
      .from(servers)
      .where(and(inArray(servers.id, serverIds), this.visibilityPredicate(principal, this.db)));
    const visible = new Set(visibleRows.map((row) => row.id));
    return rows.map((row) => this.toClaim(row, visible.has(row.serverId) ? row.serverId : null));
  }

  private async loadClaimableServerIds(principal: FeatureUser): Promise<string[]> {
    if (this.boot.serverIds.length === 0) return [];
    const rows = await this.db
      .select({ id: servers.id })
      .from(servers)
      .where(
        and(
          inArray(servers.id, [...this.boot.serverIds]),
          this.visibilityPredicate(principal, this.db),
          eq(servers.provider, 'VANILLA'),
          eq(servers.version, ELIGIBLE_VERSION),
          eq(servers.onlineMode, false),
          inArray(servers.status, ['RUNNING', 'STOPPED']),
        ),
      )
      .orderBy(asc(servers.id));
    return rows.map((row) => row.id);
  }

  private toClaim(
    row: {
      readonly linkId: string;
      readonly name: string;
      readonly offlineUuid: string;
      readonly recordedAt: Date;
    },
    serverId: string | null,
  ): OfflineLinkClaim {
    return {
      linkId: row.linkId,
      serverId,
      kind: LINK_KIND,
      name: row.name,
      offlineUuid: row.offlineUuid,
      recordedAt: row.recordedAt.toISOString(),
    };
  }

  private resolveStepUpKind(user: FeatureUser): 'password' | 'google' | null {
    if (user.passwordHash !== null) return 'password';
    if (user.googleId !== null && this.googleTokenService.isConfigured()) return 'google';
    return null;
  }

  private async readDbNowMs(tx: OfflineTx): Promise<number> {
    const rows: unknown = await tx.execute(sql`SELECT now() AS now`);
    const first = Array.isArray(rows) ? rows[0] : undefined;
    if (first === null || typeof first !== 'object') throw offlineStateUnavailable();
    // SAFETY: raw driver row object; the `now` column is the only selected field.
    const raw = (first as { now?: unknown }).now;
    const date = raw instanceof Date ? raw : typeof raw === 'string' ? new Date(raw) : null;
    if (date === null || Number.isNaN(date.getTime())) throw offlineStateUnavailable();
    return date.getTime();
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

  private consumeUserLane(
    lane: 'read:user' | 'post:user',
    userId: string,
    limits: { readonly limit: number; readonly ttlMs: number },
  ): void {
    const decision = this.rateLimiter.consume(lane, userId, limits.limit, limits.ttlMs);
    if (!decision.allowed) throw offlineRateLimited(decision.retryAfterSeconds);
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
      throw offlineSessionInvalid();
    }
    let verified: { refreshRowId: string; refreshExp: number };
    try {
      verified = await this.refreshSessionVerifier.verify(rawRefreshToken, userId);
    } catch (error) {
      if (error instanceof ConsoleSessionInvalidError) throw offlineSessionInvalid();
      if (error instanceof ConsoleStreamStateUnavailableError) throw offlineStateUnavailable();
      throw offlineStateUnavailable();
    }
    if (verified.refreshExp <= Date.now()) throw offlineSessionInvalid();
    return {
      refreshRowId: verified.refreshRowId,
      refreshExp: verified.refreshExp,
      accessExp: accessExpiresAtMs,
    };
  }

  private async selectUser(
    executor: Pick<DrizzleDB, 'select'> | OfflineTx,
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

  private async setTransactionBounds(tx: OfflineTx): Promise<void> {
    await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '1s'`);
  }

  private mapTransactionError(error: unknown): unknown {
    if (error instanceof HttpException) return error;
    const code = pgErrorCode(error);
    if (code === '23505') {
      this.recordProbe(PROBE_RESERVATION_CONFLICT);
      return offlineLinkConflict();
    }
    return offlineStateUnavailable();
  }

  private async loadUser(userId: string): Promise<FeatureUser | null> {
    return this.selectUser(this.db, userId, null);
  }

  private assertUsableUser(user: FeatureUser | null | undefined): asserts user is FeatureUser {
    if (user === null || user === undefined) throw offlineSessionInvalid();
    if (user.status === 'PENDING') throw new ForbiddenException({ error: 'AccountPending' });
    if (user.status === 'BANNED') throw new ForbiddenException({ error: 'AccountBanned' });
    if (user.mustChangePassword) throw new ForbiddenException({ error: 'PasswordChangeRequired' });
  }

  private recordProbe(kind: typeof PROBE_STEP_UP_DENIED | typeof PROBE_RESERVATION_CONFLICT): void {
    this.probeCounters.set(kind, (this.probeCounters.get(kind) ?? 0) + 1);
  }
}
