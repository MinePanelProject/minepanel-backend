import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  DeferPermissionCheck,
  RequiresPermission,
} from 'src/common/decorators/permissions.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamForbiddenError,
  ConsoleStreamNotFoundError,
  ConsoleStreamRateLimitError,
  ConsoleStreamStateUnavailableError,
  ConsoleStreamTargetUnavailableError,
} from './realtime.errors';
import { ConsoleStreamEnabledGuard } from './stream-enabled.guard';
import { ConsoleStreamTicketService, parseTicketRequestBody } from './stream-ticket.service';

type CookieJar = { access_token?: unknown; refresh_token?: unknown };
type RequestCookies = Request & { cookies?: CookieJar; requestId?: string };

const parseStringValue = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const parseTicketHttpError = (error: unknown): Error => {
  if (error instanceof ConsoleSessionInvalidError) {
    return new UnauthorizedException({
      error: 'ConsoleSessionInvalid',
      message: 'Console session invalid',
    });
  }
  if (error instanceof ConsoleStreamForbiddenError) {
    return new ForbiddenException();
  }
  if (error instanceof ConsoleStreamNotFoundError) {
    return new NotFoundException();
  }
  if (error instanceof ConsoleStreamTargetUnavailableError) {
    return new HttpException(
      { error: 'ConsoleTargetUnavailable', message: 'Console target unavailable' },
      HttpStatus.CONFLICT,
    );
  }
  if (error instanceof ConsoleStreamRateLimitError) {
    return new HttpException(
      { error: 'RATE_LIMITED', message: 'Too many requests' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (error instanceof ConsoleStreamStateUnavailableError) {
    return new ServiceUnavailableException({
      error: 'ConsoleStateUnavailable',
      message: 'Console state unavailable',
    });
  }
  if (error instanceof HttpException) return error;
  return error instanceof Error ? error : new Error('Unexpected console stream error');
};

const parseTicketBodyForHttp = (value: unknown): Readonly<{ serverId: string }> => {
  try {
    return parseTicketRequestBody(value);
  } catch {
    throw new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
};

export const realtimeTicketBodyPipe = { transform: parseTicketBodyForHttp };

@ApiTags('realtime')
@Controller('realtime')
export class RealtimeController {
  constructor(private readonly ticketService: ConsoleStreamTicketService) {}

  @Roles('ADMIN', 'MOD')
  @RequiresPermission('SERVER_CONSOLE_READ')
  @DeferPermissionCheck()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(ConsoleStreamEnabledGuard)
  @ApiOperation({ summary: 'Mint a single-use read-only console-stream ticket' })
  @ApiResponse({ status: 200, description: 'Opaque single-use ticket and expiry' })
  @ApiResponse({ status: 400, description: 'ValidationError' })
  @ApiResponse({ status: 401, description: 'ConsoleSessionInvalid' })
  @ApiResponse({ status: 403, description: 'FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'ConsoleTargetUnavailable' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  @ApiResponse({ status: 503, description: 'ConsoleStateUnavailable' })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['serverId'],
      properties: { serverId: { type: 'string', format: 'uuid' } },
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('ticket')
  async mintTicket(
    @Body(realtimeTicketBodyPipe) body: Readonly<{ serverId: string }>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<Readonly<{ ticket: string; expiresAt: string }>> {
    res.setHeader('Cache-Control', 'no-store');
    // SAFETY: cookie-parser and requestIdMiddleware attach cookies/requestId on the Express Request before this handler.
    const request = req as RequestCookies;
    const requestId = request.requestId ?? req.headers['x-request-id'];
    try {
      return await this.ticketService.mint({
        serverId: body.serverId,
        accessToken: parseStringValue(request.cookies?.access_token),
        refreshToken: parseStringValue(request.cookies?.refresh_token),
        origin: req.headers.origin,
        requestId: parseStringValue(requestId) ?? '',
      });
    } catch (error) {
      throw parseTicketHttpError(error);
    }
  }
}
