import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, gte, lt, lte, or, sql } from 'drizzle-orm';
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
  PlayerTelemetryRateLimitError,
  PlayerTelemetryStateUnavailableError,
  PlayerTelemetryValidationError,
} from './player-telemetry.errors';
import {
  decodePlayerTelemetryCursor,
  encodePlayerTelemetryCursor,
  type PlayerTelemetryCursor,
} from './player-telemetry-cursor';
import { PlayerTelemetryRateLimiter } from './player-telemetry-rate-limiter';
import { playerTelemetryRetainedFrom } from './player-telemetry-retention';

const SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SAMPLE_FRESH_MS = 75_000;
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type PlayerTelemetryPrincipal = Readonly<{ id: string; role: string }>;
export type PlayerTelemetryCoverage = {
  state: PlayerEventsState;
  coverageSince: string | null;
  retainedFrom: string | null;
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

export type PlayerTelemetryStatisticsQuery = Readonly<{ from?: unknown; to?: unknown }>;
export type PlayerTelemetryStatisticsCoverage = PlayerTelemetryCoverage & {
  statisticsSince: string | null;
};
export type PlayerTelemetryStatistics = {
  window: { from: string; to: string };
  clamped: boolean;
  incomplete: boolean;
  observed: {
    joins: number;
    leaves: number;
    distinctJoiningNames: number;
    completeSessions: number;
    partialSessions: number;
    completeDurationMs: number;
  };
  coverage: PlayerTelemetryStatisticsCoverage;
};
export type PlayerTelemetryEvents = {
  items: PlayerTelemetryEventItem[];
  nextCursor: string | null;
  window: { from: string; to: string };
  clamped: boolean;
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
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    throw new PlayerTelemetryValidationError();
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || (field === 'from' && date.getTime() < 0)) {
    throw new PlayerTelemetryValidationError();
  }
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
    try {
      return await this.db.transaction(async (tx) => {
        await this.beginReadOnly(tx);
        const server = await this.authorize(principal, serverId, tx);
        this.rateLimiter.consume(principal.id);
        const state = await this.loadState(server.id, tx);
        return this.toSummary(state);
      });
    } catch (error) {
      throw this.toStateError(
        error instanceof Error ? error : new Error('telemetry transaction failed'),
      );
    }
  }

  async events(
    principal: PlayerTelemetryPrincipal,
    serverId: string,
    query: PlayerTelemetryEventsQuery,
  ): Promise<PlayerTelemetryEvents> {
    const kind = parseKind(query.kind);
    const limit = parseLimit(query.limit);
    const explicitFrom = parseDate(query.from, 'from');
    const explicitTo = parseDate(query.to, 'to');
    const now = Date.now();
    let from = explicitFrom ?? new Date(now - DEFAULT_WINDOW_MS);
    let to = explicitTo ?? new Date(now);
    let ceiling = 0;
    let afterObservedAt: Date | null = null;
    let afterSeq = 0;
    let decoded: PlayerTelemetryCursor | null = null;
    if (query.cursor !== undefined && query.cursor !== '') {
      const parsedCursor = z.string().min(1).max(2048).safeParse(query.cursor);
      if (!parsedCursor.success) throw new PlayerTelemetryValidationError();
      decoded = this.decodeCursor(parsedCursor.data);
      if (
        decoded.kind !== kind ||
        decoded.limit !== limit ||
        (explicitFrom !== undefined && Date.parse(decoded.from) !== explicitFrom.getTime()) ||
        (explicitTo !== undefined && Date.parse(decoded.to) !== explicitTo.getTime())
      ) {
        throw new PlayerTelemetryValidationError();
      }
      from = new Date(decoded.from);
      to = new Date(decoded.to);
      ceiling = decoded.ceiling;
      afterObservedAt = new Date(decoded.afterObservedAt);
      afterSeq = decoded.afterSeq;
    }
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      throw new PlayerTelemetryValidationError();
    }
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw new PlayerTelemetryValidationError();
    }

    const window = { from, to, kind, limit };
    try {
      return await this.db.transaction(async (tx) => {
        await this.beginReadOnly(tx);
        const server = await this.authorize(principal, serverId, tx);
        if (decoded !== null && decoded.serverId !== server.id) {
          throw new PlayerTelemetryValidationError();
        }
        this.rateLimiter.consume(principal.id);
        const state = await this.loadState(server.id, tx);
        ceiling = decoded?.ceiling ?? state?.lastEventSequence ?? 0;
        const retainedFrom = playerTelemetryRetainedFrom(state?.retainedFrom, now);
        const queryFrom = new Date(Math.max(window.from.getTime(), retainedFrom.getTime()));
        const conditions = [
          eq(playerEvents.serverId, server.id),
          gte(playerEvents.observedAt, queryFrom),
          lt(playerEvents.observedAt, window.to),
          lte(playerEvents.seq, ceiling),
        ];
        if (window.kind !== null) conditions.push(eq(playerEvents.kind, window.kind));
        if (afterObservedAt !== null) {
          const keyset = or(
            lt(playerEvents.observedAt, afterObservedAt),
            and(eq(playerEvents.observedAt, afterObservedAt), lt(playerEvents.seq, afterSeq)),
          );
          if (keyset !== undefined) conditions.push(keyset);
        }
        const rows = await tx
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
          .limit(window.limit + 1);
        const page = rows.slice(0, window.limit);
        const last = page.at(-1);
        let nextCursor: string | null = null;
        if (rows.length > window.limit && last !== undefined) {
          nextCursor = this.encodeCursor({
            v: 1,
            serverId: server.id,
            kind: window.kind,
            from: queryFrom.toISOString(),
            to: window.to.toISOString(),
            limit: window.limit,
            ceiling,
            afterObservedAt: last.observedAt.toISOString(),
            afterSeq: last.seq,
            issuedAt: now,
          });
        }
        return {
          items: page.map((row) => ({
            id: row.id,
            kind: row.kind,
            playerName: row.playerName,
            observedAt: row.observedAt.toISOString(),
          })),
          nextCursor,
          window: { from: queryFrom.toISOString(), to: window.to.toISOString() },
          clamped: queryFrom.getTime() !== window.from.getTime(),
          coverage: this.toCoverage(state, now),
        };
      });
    } catch (error) {
      throw this.toStateError(
        error instanceof Error ? error : new Error('telemetry transaction failed'),
      );
    }
  }

  async statistics(
    principal: PlayerTelemetryPrincipal,
    serverId: string,
    query: PlayerTelemetryStatisticsQuery,
  ): Promise<PlayerTelemetryStatistics> {
    if (!SERVER_ID.test(serverId)) throw new PlayerTelemetryNotFoundError();
    const now = Date.now();
    const explicitFrom = parseDate(query.from, 'from');
    const explicitTo = parseDate(query.to, 'to');
    const from = explicitFrom ?? new Date(now - DEFAULT_WINDOW_MS);
    const to = explicitTo ?? new Date(now);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
      throw new PlayerTelemetryValidationError();
    }
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw new PlayerTelemetryValidationError();
    }
    try {
      return await this.db.transaction(async (tx) => {
        await this.beginReadOnly(tx);
        const server = await this.authorize(principal, serverId, tx);
        this.rateLimiter.consume(principal.id);
        const state = await this.loadState(server.id, tx);
        const retainedFrom = playerTelemetryRetainedFrom(state?.retainedFrom, now);
        const statisticsSince = state?.statsCoverageSince ?? null;
        const coverage: PlayerTelemetryStatisticsCoverage = {
          ...this.toCoverage(state, now),
          statisticsSince: iso(statisticsSince),
        };
        const zero = {
          joins: 0,
          leaves: 0,
          distinctJoiningNames: 0,
          completeSessions: 0,
          partialSessions: 0,
          completeDurationMs: 0,
        };
        const queryFrom =
          statisticsSince === null
            ? new Date(Math.max(from.getTime(), retainedFrom.getTime()))
            : new Date(Math.max(from.getTime(), retainedFrom.getTime(), statisticsSince.getTime()));
        if (statisticsSince === null) {
          return {
            window: { from: queryFrom.toISOString(), to: to.toISOString() },
            clamped: queryFrom.getTime() !== from.getTime(),
            incomplete: true,
            observed: zero,
            coverage,
          };
        }
        if (queryFrom >= to) {
          return {
            window: { from: queryFrom.toISOString(), to: to.toISOString() },
            clamped: queryFrom.getTime() !== from.getTime(),
            incomplete: true,
            observed: zero,
            coverage,
          };
        }
        const fromIso = queryFrom.toISOString();
        const toIso = to.toISOString();
        const [eventRow] = await tx.execute(sql`
          SELECT
            count(*) FILTER (WHERE kind = 'join') AS joins,
            count(*) FILTER (WHERE kind = 'leave') AS leaves,
            count(DISTINCT normalized_name) FILTER (WHERE kind = 'join') AS distinct_joining_names
          FROM player_events
          WHERE server_id = ${server.id}
            AND observed_at >= ${fromIso}
            AND observed_at < ${toIso}
        `);
        const [sessionRow] = await tx.execute(sql`
          SELECT
            count(*) FILTER (WHERE quality = 'complete') AS complete_sessions,
            count(*) FILTER (WHERE quality = 'partial') AS partial_sessions,
            COALESCE(sum(duration_ms) FILTER (WHERE quality = 'complete'), 0) AS complete_duration_ms
          FROM player_sessions
          WHERE server_id = ${server.id}
            AND ended_at IS NOT NULL
            AND ended_at >= ${fromIso}
            AND ended_at < ${toIso}
        `);
        const observed = {
          joins: Number(eventRow?.joins ?? 0),
          leaves: Number(eventRow?.leaves ?? 0),
          distinctJoiningNames: Number(eventRow?.distinct_joining_names ?? 0),
          completeSessions: Number(sessionRow?.complete_sessions ?? 0),
          partialSessions: Number(sessionRow?.partial_sessions ?? 0),
          completeDurationMs: Number(sessionRow?.complete_duration_ms ?? 0),
        };
        return {
          window: { from: fromIso, to: toIso },
          clamped: queryFrom.getTime() !== from.getTime(),
          incomplete:
            from.getTime() < statisticsSince.getTime() || from.getTime() < retainedFrom.getTime(),
          observed,
          coverage,
        };
      });
    } catch (error) {
      throw this.toStateError(
        error instanceof Error ? error : new Error('telemetry transaction failed'),
      );
    }
  }

  private async authorize(
    principal: PlayerTelemetryPrincipal,
    serverId: string,
    executor: Pick<DrizzleDB, 'select'>,
  ): Promise<Server> {
    if (
      !parsePlayerTelemetryFlag(this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'))
        .enabled
    ) {
      throw new PlayerTelemetryNotFoundError();
    }
    if (!SERVER_ID.test(serverId)) throw new PlayerTelemetryNotFoundError();
    try {
      const [user] = await executor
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
      const server = await this.serversService.findVisibleServerForConsole(
        serverId,
        { id: principal.id, role: user.role },
        executor,
      );
      if (server === null) throw new PlayerTelemetryNotFoundError();
      if (user.role === 'USER') throw new PlayerTelemetryForbiddenError();
      if (user.role === 'MOD') {
        const granted = await hasModPermission(executor, {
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

  private async beginReadOnly(tx: Pick<DrizzleDB, 'execute'>): Promise<void> {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    await tx.execute(sql`SET LOCAL statement_timeout = '250ms'`);
    await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
  }

  private toStateError(error: Error): Error {
    if (
      error instanceof PlayerTelemetryNotFoundError ||
      error instanceof PlayerTelemetryForbiddenError ||
      error instanceof PlayerTelemetryValidationError ||
      error instanceof PlayerTelemetryRateLimitError ||
      error instanceof PlayerTelemetryStateUnavailableError
    ) {
      return error;
    }
    return new PlayerTelemetryStateUnavailableError();
  }

  private toSummary(
    state: Awaited<ReturnType<PlayerTelemetryService['loadState']>>,
  ): PlayerTelemetrySummary {
    const onlineState = this.deriveOnlineState(state, Date.now());
    return {
      online: {
        count: onlineState === 'fresh' && state?.onlineCount !== null ? state.onlineCount : null,
        observedAt: iso(state?.onlineObservedAt),
        state: onlineState,
      },
      events: this.toCoverage(state, Date.now()),
    };
  }

  private toCoverage(
    state: Awaited<ReturnType<PlayerTelemetryService['loadState']>>,
    now: number,
  ): PlayerTelemetryCoverage {
    return {
      state: state?.eventsState ?? 'starting',
      coverageSince: iso(state?.eventsCoverageSince),
      retainedFrom: iso(playerTelemetryRetainedFrom(state?.retainedFrom, now)),
      lastVerifiedAt: iso(state?.eventsLastVerifiedAt),
    };
  }

  private async loadState(serverId: string, executor: Pick<DrizzleDB, 'select'>) {
    try {
      const [row] = await executor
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
