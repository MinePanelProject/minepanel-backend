import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { AuditService } from 'src/audit/audit.service';
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  SYSTEM_EVENT_TYPES,
  userActor,
} from 'src/audit/audit-actions';
import { SYSTEM_ACTOR } from 'src/common/event-record';
import { SystemEventsService } from 'src/system-events/system-events.service';
import { type PublicUser, toPublicUser } from 'src/users/public-user';
import { AuthService, type AuthTokens } from './auth.service';
import { GoogleTokenService } from './google-token.service';
import { IdentityService } from './identity.service';
import { OAuthChallengeService } from './oauth-challenge.service';

export type GoogleLoginOutcome =
  | { status: 'Authenticated'; session: AuthTokens }
  | { status: 'LinkConfirmationRequired' };

@Injectable()
export class GoogleOAuthService {
  private readonly logger = new Logger(GoogleOAuthService.name);

  constructor(
    private readonly authService: AuthService,
    private readonly googleTokenService: GoogleTokenService,
    private readonly identityService: IdentityService,
    private readonly oauthChallengeService: OAuthChallengeService,
    private readonly audit: AuditService,
    private readonly systemEvents: SystemEventsService,
  ) {}

  async login(credential: string): Promise<GoogleLoginOutcome> {
    let failureAudited = false;
    let sessionIssued = false;
    let targetUserId: string | null = null;
    try {
      const claims = await this.googleTokenService.verifyCredential(credential);
      const consumed = await this.oauthChallengeService.verifyAndConsume('google', claims.nonce);
      if (!consumed) {
        await this.recordOAuthFailure(AUDIT_ACTIONS.authOAuthLogin, null, 'invalid_challenge');
        failureAudited = true;
        throw new UnauthorizedException({ error: 'InvalidGoogleChallenge' });
      }

      const resolution = await this.identityService.resolveProviderIdentity({
        provider: 'google',
        providerId: claims.sub,
        email: claims.email,
        username: this.usernameForClaims(claims.email, claims.name),
      });

      if (resolution.kind === 'linkConfirmationRequired') {
        await this.recordOAuthFailure(
          AUDIT_ACTIONS.authOAuthLogin,
          resolution.user.id,
          'link_confirmation_required',
        );
        return { status: 'LinkConfirmationRequired' };
      }

      targetUserId = resolution.user.id;
      const session = await this.authService.issueProviderSession(resolution.user);
      sessionIssued = true;
      const actor = userActor(resolution.user.id);
      await this.audit.record({
        actor,
        action: AUDIT_ACTIONS.authOAuthLogin,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: resolution.user.id,
        outcome: 'SUCCESS',
        metadata: {
          provider: 'google',
          accountCreated: resolution.kind === 'created',
        },
      });
      if (resolution.kind === 'created') {
        await this.systemEvents.emit({
          type: SYSTEM_EVENT_TYPES.userRegistered,
          actor,
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: resolution.user.id,
          payload: {
            provider: 'google',
            status: resolution.user.status,
            role: resolution.user.role,
          },
        });
      }

      return {
        status: 'Authenticated',
        session,
      };
    } catch (error) {
      if (!failureAudited && !sessionIssued) {
        await this.recordOAuthFailure(
          AUDIT_ACTIONS.authOAuthLogin,
          targetUserId,
          'oauth_login_rejected',
        );
      }
      throw error;
    }
  }

  async linkAuthenticatedUser(userId: string, credential: string): Promise<PublicUser> {
    let failureAudited = false;
    try {
      const claims = await this.googleTokenService.verifyCredential(credential);
      const consumed = await this.oauthChallengeService.verifyAndConsume('google', claims.nonce);
      if (!consumed) {
        await this.recordOAuthFailure(AUDIT_ACTIONS.authOAuthLink, userId, 'invalid_challenge');
        failureAudited = true;
        throw new UnauthorizedException({ error: 'InvalidGoogleChallenge' });
      }

      const user = await this.identityService.linkGoogleIdentity(userId, claims.sub);
      return toPublicUser(user);
    } catch (error) {
      if (!failureAudited) {
        await this.recordOAuthFailure(AUDIT_ACTIONS.authOAuthLink, userId, 'oauth_link_rejected');
      }
      throw error;
    }
  }

  private async recordOAuthFailure(
    action: string,
    userId: string | null,
    reason: string,
  ): Promise<void> {
    try {
      await this.audit.record({
        actor: userId ? userActor(userId) : SYSTEM_ACTOR,
        action,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: userId,
        outcome: 'FAILURE',
        metadata: { provider: 'google', reason },
      });
    } catch (error) {
      this.logger.warn(
        `OAuth denial audit could not be recorded: ${
          error instanceof Error ? error.name : 'unknown_error'
        }`,
      );
    }
  }

  private usernameForClaims(email: string, displayName?: string): string {
    const source = displayName?.trim() || email.slice(0, email.indexOf('@'));
    const normalized = source
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32);

    return (normalized || 'user').padEnd(3, '_');
  }
}
