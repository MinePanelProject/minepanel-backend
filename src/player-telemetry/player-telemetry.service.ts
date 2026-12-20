import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, gte, lt, lte, or } from 'drizzle-orm';
import { hasModPermission } from 'src/auth/mod-permission-policy';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { playerCollectionState, playerEvents, type Server, users } from 'src/db/schema';
import { ServersService } from 'src/servers/servers.service';
import { z } from 'zod';
import {
  type PlayerEventKind,
  type PlayerEventsState,
  type PlayerOnlineState,
  parsePlayerTelemetryFlag,
} from './player-telemetry.config';
import {
  PlayerTelemetryForbiddenError,
  PlayerTelemetryNotFoundError,
  PlayerTelemetryStateUnavailableError,
  PlayerTelemetryValidationError,
} from './player-telemetry.errors';
import {
  decodePlayerTelemetryCursor,
  encodePlayerTelemetryCursor,
  type PlayerTelemetryCursor,
} from './player-telemetry-cursor';
import { PlayerTelemetryRateLimiter } from './player-telemetry-rate-limiter';

const SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SAMPLE_FRESH_MS = 75_000;
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type PlayerTelemetryPrincipal = Readonly<{ id: string; role: string }>;
export type PlayerTelemetryCoverage = {
  state: PlayerEventsState;
  coverageSince: string | null;
  lastVerifiedAt: string | null;
};
export type PlayerTelemetrySummary = {
  online: { count: number | null; observedAt: string | null; state: PlayerOnlineState };
  events: PlayerTelemetryCoverage;
};
export type PlayerTelemetryEventItem = {
  id: string;
  kind: PlayerEventKind;
  playerName: string;
  observedAt: string;
};
export type PlayerTelemetryEvents = {
  items: PlayerTelemetryEventItem[];
  nextCursor: string | null;
  coverage: PlayerTelemetryCoverage;
};
export type PlayerTelemetryEventsQuery = Readonly<{
  from?: unknown;
  to?: unknown;
  kind?: unknown;
  limit?: unknown;
  cursor?: unknown;
}>;

const iso = (value: Date | null | undefined): string | null =>
  value === null || value === undefined ? null : value.toISOString();

const parseDate = (value: unknown, field: string): Date | undefined => {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new PlayerTelemetryValidationError();
  }
  const date = new Date(value);
  if (field === 'from' && date.getTime() < 0) throw new PlayerTelemetryValidationError();
  return date;
};

const parseLimit = (value: unknown): number => {
  if (value === undefined || value === '') return 25;
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) {
    throw new PlayerTelemetryValidationError();
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new PlayerTelemetryValidationError();
  }
  return limit;
};

const parseKind = (value: unknown): PlayerEventKind | null => {
  if (value === undefined || value === '') return null;
  if (value === 'join' || value === 'leave') return value;
  throw new PlayerTelemetryValidationError();
};

@Injectable()
export class PlayerTelemetryService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly serversService: ServersService,
    private readonly rateLimiter: PlayerTelemetryRateLimiter,
  ) {}

  async summary(
    principal: PlayerTelemetryPrincipal,
    serverId: string,
  ): Promise<PlayerTelemetrySummary> {
    const server = await this.authorize(principal, serverId);
    this.rateLimiter.consume(principal.id);
    const state = await this.loadState(server.id);
    const now = Date.now();
    const onlineState = this.deriveOnlineState(state, now);
    const eventsState = state?.eventsState ?? 'starting';
    return {
      online: {
        count: onlineState === 'fresh' && state?.onlineCount !== null ? state.onlineCount : null,
        observedAt: iso(state?.onlineObservedAt),
        state: onlineState,
      },
      events: {
        state: eventsState,
        coverageSince: iso(state?.eventsCoverageSince),
        lastVerifiedAt: iso(state?.eventsLastVerifiedAt),
      },
    };
  }

  async events(
    principal: PlayerTelemetryPrincipal,
    serverId: string,
    query: PlayerTelemetryEventsQuery,
  ): Promise<PlayerTelemetryEvents> {
    const server = await this.authorize(principal, serverId);
    this.rateLimiter.consume(principal.id);
    const kind = parseKind(query.kind);
    const limit = parseLimit(query.limit);
    const now = Date.now();
    const explicitFrom = parseDate(query.from, 'from');
    const explicitTo = parseDate(query.to, 'to');
    let from = explicitFrom ?? new Date(now - DEFAULT_WINDOW_MS);
    let to = explicitTo ?? new Date(now);
    let ceiling = 0;
    let afterObservedAt: Date | null = null;
    let afterSeq = 0;

    const state = await this.loadState(server.id);
    ceiling = state?.lastEventSequence ?? 0;

    if (query.cursor !== undefined && query.cursor !== '') {
      const parsedCursor = z.string().min(1).max(2048).safeParse(query.cursor);
      if (!parsedCursor.success) throw new PlayerTelemetryValidationError();
      const cursor = this.decodeCursor(parsedCursor.data);
      if (
        cursor.serverId !== server.id ||
        cursor.kind !== kind ||
        cursor.limit !== limit ||
        (explicitFrom !== undefined && Date.parse(cursor.from) !== explicitFrom.getTime()) ||
        (explicitTo !== undefined && Date.parse(cursor.to) !== explicitTo.getTime())
      ) {
        throw new PlayerTelemetryValidationError();
      }
      from = new Date(cursor.from);
      to = new Date(cursor.to);
      ceiling = cursor.ceiling;
      afterObservedAt = new Date(cursor.afterObservedAt);
      afterSeq = cursor.afterSeq;
    }

    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      throw new PlayerTelemetryValidationError();
    }
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw new PlayerTelemetryValidationError();
    }

    const conditions = [
      eq(playerEvents.serverId, server.id),
      gte(playerEvents.observedAt, from),
      lt(playerEvents.observedAt, to),
      lte(playerEvents.seq, ceiling),
    ];
    if (kind !== null) conditions.push(eq(playerEvents.kind, kind));
    if (afterObservedAt !== null) {
      const keyset = or(
        lt(playerEvents.observedAt, afterObservedAt),
        and(eq(playerEvents.observedAt, afterObservedAt), lt(playerEvents.seq, afterSeq)),
      );
      if (keyset !== undefined) conditions.push(keyset);
    }

    const rows = await this.db
      .select({
        id: playerEvents.id,
        seq: playerEvents.seq,
        kind: playerEvents.kind,
        playerName: playerEvents.playerName,
        observedAt: playerEvents.observedAt,
      })
      .from(playerEvents)
      .where(and(...conditions))
      .orderBy(desc(playerEvents.observedAt), desc(playerEvents.seq))
      .limit(limit + 1);

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last !== undefined
        ? this.encodeCursor({
            v: 1,
            serverId: server.id,
            kind,
            from: from.toISOString(),
            to: to.toISOString(),
            limit,
            ceiling,
            afterObservedAt: last.observedAt.toISOString(),
            afterSeq: last.seq,
            issuedAt: now,
          })
        : null;

    return {
      items: page.map((row) => ({
        id: row.id,
        kind: row.kind,
        playerName: row.playerName,
        observedAt: row.observedAt.toISOString(),
      })),
      nextCursor,
      coverage: {
        state: state?.eventsState ?? 'starting',
        coverageSince: iso(state?.eventsCoverageSince),
        lastVerifiedAt: iso(state?.eventsLastVerifiedAt),
      },
    };
  }

  private async authorize(principal: PlayerTelemetryPrincipal, serverId: string): Promise<Server> {
    if (
      !parsePlayerTelemetryFlag(this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'))
        .enabled
    ) {
      throw new PlayerTelemetryNotFoundError();
    }
    if (!SERVER_ID.test(serverId)) throw new PlayerTelemetryNotFoundError();
    try {
      const [user] = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, principal.id))
        .limit(1);
      if (
        user === undefined ||
        user.status !== 'ACTIVE' ||
        user.mustChangePassword ||
        (user.role !== 'ADMIN' && user.role !== 'MOD' && user.role !== 'USER')
      ) {
        throw new PlayerTelemetryForbiddenError();
      }
      const server = await this.serversService.findVisibleServerForConsole(serverId, {
        id: principal.id,
        role: user.role,
      });
      if (server === null) throw new PlayerTelemetryNotFoundError();
      if (user.role === 'USER') throw new PlayerTelemetryForbiddenError();
      if (user.role === 'MOD') {
        const granted = await hasModPermission(this.db, {
          userId: principal.id,
          permission: 'SERVER_PLAYER_TELEMETRY_READ',
          serverId: server.id,
        });
        if (!granted) throw new PlayerTelemetryForbiddenError();
      }
      return server;
    } catch (error) {
      if (
        error instanceof PlayerTelemetryNotFoundError ||
        error instanceof PlayerTelemetryForbiddenError ||
        error instanceof PlayerTelemetryValidationError
      ) {
        throw error;
      }
      throw new PlayerTelemetryStateUnavailableError();
    }
  }

  private async loadState(serverId: string) {
    try {
      const [row] = await this.db
        .select()
        .from(playerCollectionState)
        .where(eq(playerCollectionState.serverId, serverId))
        .limit(1);
      return row ?? null;
    } catch {
      throw new PlayerTelemetryStateUnavailableError();
    }
  }

  private deriveOnlineState(
    state: Awaited<ReturnType<PlayerTelemetryService['loadState']>>,
    now: number,
  ): PlayerOnlineState {
    if (state === null) return 'starting';
    if (state.onlineState !== 'fresh') return state.onlineState;
    if (state.onlineObservedAt === null || state.onlineCount === null) return 'starting';
    return now - state.onlineObservedAt.getTime() <= SAMPLE_FRESH_MS ? 'fresh' : 'stale';
  }

  private decodeCursor(raw: string): PlayerTelemetryCursor {
    const key = this.configService.get<string>('ENCRYPTION_KEY');
    if (key === undefined || key.length === 0) throw new PlayerTelemetryStateUnavailableError();
    return decodePlayerTelemetryCursor(raw, key);
  }

  private encodeCursor(payload: PlayerTelemetryCursor): string {
    const key = this.configService.get<string>('ENCRYPTION_KEY');
    if (key === undefined || key.length === 0) throw new PlayerTelemetryStateUnavailableError();
    return encodePlayerTelemetryCursor(payload, key);
  }
}
