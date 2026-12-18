import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessTokenService } from 'src/auth/access-token.service';
import { hasModPermission } from 'src/auth/mod-permission-policy';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import { parseConsoleFlag } from 'src/console/console-config';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { ServersService } from 'src/servers/servers.service';
import {
  CONSOLE_STREAM_READ_PERMISSION,
  CONSOLE_STREAM_TICKET_GLOBAL_LIMIT,
  CONSOLE_STREAM_TICKET_MAX_BUCKETS,
  CONSOLE_STREAM_TICKET_PER_PRINCIPAL_LIMIT,
  CONSOLE_STREAM_TICKET_RATE_WINDOW_MS,
  CONSOLE_STREAM_TIMINGS,
  type ConsoleStreamTimings,
} from './realtime.constants';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamForbiddenError,
  ConsoleStreamNotFoundError,
  ConsoleStreamRateLimitError,
  ConsoleStreamStateUnavailableError,
  ConsoleStreamTargetUnavailableError,
  StreamValidationError,
} from './realtime.errors';
import { ConsoleStreamTicketStore } from './stream-ticket.store';

export type MintTicketInput = Readonly<{
  serverId: string;
  accessToken: string | undefined;
  refreshToken: string | undefined;
  origin: string | undefined;
  requestId: string;
}>;

export type MintedTicket = Readonly<{ ticket: string; expiresAt: string }>;

type RateBucket = { windowStart: number; count: number };

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

@Injectable()
export class ConsoleStreamTicketService {
  private readonly userBuckets = new Map<string, RateBucket>();
  private globalBucket: RateBucket = { windowStart: 0, count: 0 };
  private readonly canonicalOrigin: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly accessTokenService: AccessTokenService,
    private readonly refreshVerifier: RefreshSessionVerifier,
    private readonly serversService: ServersService,
    private readonly store: ConsoleStreamTicketStore,
    @Inject(CONSOLE_STREAM_TIMINGS) private readonly timings: ConsoleStreamTimings,
    @Inject(DRIZZLE) private readonly db: Pick<DrizzleDB, 'select'>,
  ) {
    this.canonicalOrigin = getCanonicalCorsOrigin(configService);
  }

  async mint(input: MintTicketInput): Promise<MintedTicket> {
    const flag = parseConsoleFlag(this.configService.get<string>('SERVER_CONSOLE_STREAM_ENABLED'));
    if (!flag.enabled) throw new NotFoundException();

    if (
      input.origin !== undefined &&
      (input.origin !== input.origin.trim() || input.origin !== this.canonicalOrigin)
    ) {
      throw new ConsoleStreamForbiddenError();
    }
    const originOrNone = input.origin === undefined ? null : input.origin;

    if (!isNonEmptyString(input.accessToken)) {
      throw new ConsoleSessionInvalidError();
    }

    let principal: Awaited<ReturnType<AccessTokenService['verify']>>;
    try {
      principal = await this.accessTokenService.verify(input.accessToken);
    } catch (error) {
      // banned/PENDING accounts keep the guard-path refusal instead of collapsing into 401
      if (error instanceof ForbiddenException) throw error;
      throw new ConsoleSessionInvalidError();
    }
    if (principal.temporaryAuth || principal.mustChangePassword) {
      throw new ConsoleSessionInvalidError();
    }
    if (principal.role !== 'ADMIN' && principal.role !== 'MOD') {
      throw new ConsoleStreamForbiddenError();
    }

    const refresh = await this.refreshVerifier.verify(input.refreshToken, principal.id);
    const role = principal.role;

    let server: Awaited<ReturnType<ServersService['findVisibleServerForConsole']>>;
    try {
      server = await this.serversService.findVisibleServerForConsole(input.serverId, {
        id: principal.id,
        role,
      });
    } catch {
      throw new ConsoleStreamStateUnavailableError();
    }
    if (server === null) throw new ConsoleStreamNotFoundError();

    if (role === 'MOD') {
      let granted: boolean;
      try {
        granted = await hasModPermission(this.db, {
          userId: principal.id,
          permission: CONSOLE_STREAM_READ_PERMISSION,
          serverId: input.serverId,
        });
      } catch {
        throw new ConsoleStreamStateUnavailableError();
      }
      if (!granted) throw new ConsoleStreamForbiddenError();
    }

    if (server.status !== 'RUNNING' || server.containerId === null) {
      throw new ConsoleStreamTargetUnavailableError();
    }

    const now = Date.now();
    this.consumeRate(principal.id, now);

    const redeemBy = Math.min(now + this.timings.ticketRedeemMs, principal.exp, refresh.refreshExp);
    if (redeemBy <= now) throw new ConsoleSessionInvalidError();

    const issued = this.store.mint(
      {
        userId: principal.id,
        roleAtIssue: role,
        serverId: server.id,
        containerId: server.containerId,
        originOrNone,
        refreshRowId: refresh.refreshRowId,
        accessExp: principal.exp,
        refreshExp: refresh.refreshExp,
        redeemBy,
        requestId: input.requestId,
        now,
      },
      undefined,
    );
    if (issued === null) throw new ConsoleStreamRateLimitError();

    return { ticket: issued.ticket, expiresAt: new Date(issued.expiresAt).toISOString() };
  }

  resetRateLimits(): void {
    this.userBuckets.clear();
    this.globalBucket = { windowStart: 0, count: 0 };
  }

  private consumeRate(userId: string, now: number): void {
    const windowMs = this.timings.ticketRateWindowMs || CONSOLE_STREAM_TICKET_RATE_WINDOW_MS;
    if (
      !this.userBuckets.has(userId) &&
      this.userBuckets.size >= CONSOLE_STREAM_TICKET_MAX_BUCKETS
    ) {
      throw new ConsoleStreamRateLimitError();
    }
    let userBucket = this.userBuckets.get(userId);
    if (userBucket === undefined || now - userBucket.windowStart >= windowMs) {
      userBucket = { windowStart: now, count: 0 };
      this.userBuckets.set(userId, userBucket);
    }
    if (this.globalBucket.windowStart === 0 || now - this.globalBucket.windowStart >= windowMs) {
      this.globalBucket = { windowStart: now, count: 0 };
    }
    if (
      userBucket.count >= CONSOLE_STREAM_TICKET_PER_PRINCIPAL_LIMIT ||
      this.globalBucket.count >= CONSOLE_STREAM_TICKET_GLOBAL_LIMIT
    ) {
      throw new ConsoleStreamRateLimitError();
    }
    userBucket.count += 1;
    this.globalBucket.count += 1;
  }
}

export const parseTicketRequestBody = (input: unknown): Readonly<{ serverId: string }> => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new StreamValidationError();
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new StreamValidationError();
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== 'serverId') throw new StreamValidationError();
  // SAFETY: plain request body validated by own single key; serverId checked below.
  const serverId = (input as { serverId?: unknown }).serverId;
  if (
    typeof serverId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(serverId)
  ) {
    throw new StreamValidationError();
  }
  return Object.freeze({ serverId });
};
