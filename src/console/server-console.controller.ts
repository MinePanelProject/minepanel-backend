import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  DeferPermissionCheck,
  RequiresPermission,
} from 'src/common/decorators/permissions.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import {
  ConsoleAuditUnavailableError,
  ConsoleBusyError,
  ConsoleCapacityError,
  ConsoleDockerUnavailableError,
  ConsoleForbiddenError,
  ConsoleNotFoundError,
  ConsoleRateLimitError,
  ConsoleRconUnavailableError,
  ConsoleSessionExpiredError,
  ConsoleStateUnavailableError,
  ConsoleTargetUnavailableError,
  ConsoleTimeoutError,
  ConsoleValidationError,
} from './console.errors';
import type { ConsoleCommandRequest, ConsoleResult } from './console.types';
import { ConsoleBrokerService } from './console-broker.service';
import { consoleCommandPipe } from './console-command.pipe';
import { ConsoleEnabledGuard } from './console-enabled.guard';
import { ConsoleServerParamDto } from './console-server-param.dto';

type UserPayload = { id: string; username: string; role: string; temporaryAuth?: boolean };
type ConsoleRequest = Request & { accessTokenExpiresAtMs?: number };

const parseConsoleHttpError = (error: unknown): Error => {
  if (error instanceof ConsoleValidationError) {
    return new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
  if (error instanceof ConsoleForbiddenError) {
    return new ForbiddenException();
  }
  if (error instanceof ConsoleSessionExpiredError) {
    return new UnauthorizedException();
  }
  if (error instanceof ConsoleNotFoundError) {
    return new NotFoundException();
  }
  if (error instanceof ConsoleTargetUnavailableError) {
    return new ConflictException({
      error: 'ConsoleTargetUnavailable',
      message: 'Console target unavailable',
    });
  }
  if (error instanceof ConsoleBusyError) {
    return new ConflictException({ error: 'ConsoleBusy', message: 'Console busy' });
  }
  if (error instanceof ConsoleRateLimitError) {
    return new HttpException(
      { error: 'RATE_LIMITED', message: 'Too many requests' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (error instanceof ConsoleDockerUnavailableError) {
    return new ServiceUnavailableException({
      error: 'DockerUnavailable',
      message: 'Docker daemon unreachable',
    });
  }
  if (error instanceof ConsoleRconUnavailableError) {
    return new ServiceUnavailableException({
      error: 'RconUnavailable',
      message: 'RCON unavailable',
    });
  }
  if (error instanceof ConsoleTimeoutError) {
    return new HttpException(
      { error: 'ConsoleTimeout', message: 'Console command timed out' },
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
  if (error instanceof ConsoleStateUnavailableError) {
    return new ServiceUnavailableException({
      error: 'ConsoleStateUnavailable',
      message: 'Console state unavailable',
    });
  }
  if (error instanceof ConsoleAuditUnavailableError) {
    return new ServiceUnavailableException({
      error: 'ConsoleAuditUnavailable',
      message: 'Console audit unavailable',
    });
  }
  return error instanceof Error ? error : new Error('Unexpected console error');
};

@ApiTags('servers')
@Controller('servers')
export class ServerConsoleController {
  constructor(private readonly consoleBroker: ConsoleBrokerService) {}

  @Roles('ADMIN', 'MOD')
  @RequiresPermission('SERVER_CONSOLE_EXECUTE')
  @DeferPermissionCheck()
  @UseGuards(ConsoleEnabledGuard)
  @ApiOperation({ summary: 'Execute an allowlisted server console command through the broker' })
  @ApiResponse({ status: 200, description: 'Sanitized console output' })
  @ApiResponse({ status: 400, description: 'ValidationError' })
  @ApiResponse({ status: 409, description: 'Console busy or target unavailable' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  @ApiResponse({ status: 503, description: 'Docker, RCON, state or audit unavailable' })
  @ApiResponse({ status: 504, description: 'ConsoleTimeout' })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', maxLength: 256, example: 'list' },
      },
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':id/console/commands')
  async execute(
    @Param() param: ConsoleServerParamDto,
    @Body(consoleCommandPipe) body: ConsoleCommandRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<ConsoleResult> {
    res.setHeader('Cache-Control', 'no-store');

    const user = this.extractUser(req);
    // SAFETY: JwtAuthGuard sets accessTokenExpiresAtMs from the verified AccessTokenPrincipal.exp.
    const accessExpiresAtEpochMs = (req as ConsoleRequest).accessTokenExpiresAtMs;
    const principal =
      accessExpiresAtEpochMs === undefined
        ? { kind: 'USER' as const, userId: user.id }
        : { kind: 'USER' as const, userId: user.id, accessExpiresAtEpochMs };
    try {
      return await this.consoleBroker.execute(principal, param.id, body);
    } catch (error) {
      const mapped = parseConsoleHttpError(error);
      if (error instanceof ConsoleRateLimitError && !(error instanceof ConsoleCapacityError)) {
        const retryAfter = error.retryAfterSeconds;
        if (retryAfter !== undefined && Number.isSafeInteger(retryAfter) && retryAfter > 0) {
          res.setHeader('Retry-After', String(retryAfter));
        }
      }
      throw mapped;
    }
  }

  private extractUser(req: Request): UserPayload {
    // SAFETY: JwtAuthGuard sets Express Request.user to UserPayload before this controller reads it.
    const user = req.user as UserPayload | undefined;

    if (!user) {
      throw new UnauthorizedException();
    }

    return user;
  }
}
