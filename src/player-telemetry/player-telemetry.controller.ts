import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  PlayerTelemetryForbiddenError,
  PlayerTelemetryNotFoundError,
  PlayerTelemetryRateLimitError,
  PlayerTelemetryStateUnavailableError,
  PlayerTelemetryValidationError,
} from './player-telemetry.errors';
import {
  type PlayerTelemetryEvents,
  type PlayerTelemetryEventsQuery,
  PlayerTelemetryService,
  type PlayerTelemetryStatistics,
  type PlayerTelemetryStatisticsQuery,
  type PlayerTelemetrySummary,
} from './player-telemetry.service';

type UserPayload = { id: string; username: string; role: string };
const requestUser = (req: Request): UserPayload => {
  // SAFETY: the global JwtAuthGuard attaches the verified user payload before this handler.
  const user = (req as Request & { user?: UserPayload }).user;
  if (user === undefined) throw new ForbiddenException();
  return user;
};

const mapError = (error: Error): Error => {
  if (error instanceof PlayerTelemetryNotFoundError) return new NotFoundException();
  if (error instanceof PlayerTelemetryForbiddenError) return new ForbiddenException();
  if (error instanceof PlayerTelemetryValidationError) {
    return new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
  if (error instanceof PlayerTelemetryRateLimitError) {
    return new HttpException(
      { error: 'RATE_LIMITED', message: 'Too many requests' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (error instanceof PlayerTelemetryStateUnavailableError) {
    return new ServiceUnavailableException({
      error: 'PlayerTelemetryStateUnavailable',
      message: 'Player telemetry state unavailable',
    });
  }
  return error;
};

@ApiTags('player-telemetry')
@Controller('servers/:serverId/players')
export class PlayerTelemetryController {
  constructor(private readonly service: PlayerTelemetryService) {}

  @ApiOperation({ summary: 'Observed player count and event coverage (Slice 1)' })
  @ApiResponse({ status: 200 })
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @Get('summary')
  async summary(
    @Param('serverId') serverId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<PlayerTelemetrySummary> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      return await this.service.summary(requestUser(req), serverId);
    } catch (error) {
      if (error instanceof PlayerTelemetryRateLimitError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw mapError(error instanceof Error ? error : new Error('Player telemetry failed'));
    }
  }

  @ApiOperation({ summary: 'Observed sessions and windowed statistics (Slice 2)' })
  @ApiResponse({ status: 200 })
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('statistics')
  async statistics(
    @Param('serverId') serverId: string,
    @Query() query: PlayerTelemetryStatisticsQuery,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<PlayerTelemetryStatistics> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      return await this.service.statistics(requestUser(req), serverId, query);
    } catch (error) {
      if (error instanceof PlayerTelemetryRateLimitError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw mapError(error instanceof Error ? error : new Error('Player telemetry failed'));
    }
  }

  @ApiOperation({ summary: 'Bounded observed join/leave event history (Slice 1)' })
  @ApiResponse({ status: 200 })
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('events')
  async events(
    @Param('serverId') serverId: string,
    @Query() query: PlayerTelemetryEventsQuery,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<PlayerTelemetryEvents> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      return await this.service.events(requestUser(req), serverId, query);
    } catch (error) {
      if (error instanceof PlayerTelemetryRateLimitError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw mapError(error instanceof Error ? error : new Error('Player telemetry failed'));
    }
  }
}
