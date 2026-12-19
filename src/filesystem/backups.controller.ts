import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { RequestWithId } from 'src/common/request-id.middleware';
import {
  BackupBusyError,
  BackupDockerUnavailableError,
  BackupForbiddenError,
  BackupHelperUnavailableError,
  BackupInsufficientResourcesError,
  BackupNotFoundError,
  BackupNotStoppedError,
  BackupRateLimitedError,
  BackupStateUnavailableError,
  BackupValidationError,
} from './backup.errors';
import {
  BackupParamDto,
  BackupServerParamDto,
  EmptyBackupBodyDto,
  ListBackupsQueryDto,
} from './backup-params.dto';
import { type BackupSummary, BackupsService } from './backups.service';
import { FilesystemsEnabledGuard } from './filesystems-enabled.guard';

type UserPayload = { id: string; username: string; role: string; temporaryAuth?: boolean };

const mapBackupHttpError = (error: Error): Error => {
  if (error instanceof BackupValidationError) {
    return new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
  if (error instanceof BackupForbiddenError) return new ForbiddenException();
  if (error instanceof BackupNotFoundError) return new NotFoundException();
  if (error instanceof BackupNotStoppedError) {
    return new ConflictException({
      error: 'BackupServerNotStopped',
      message: 'Server must be stopped before a backup',
    });
  }
  if (error instanceof BackupBusyError) {
    return new ConflictException({ error: 'BackupBusy', message: 'A backup is in progress' });
  }
  if (error instanceof BackupRateLimitedError) {
    return new HttpException(
      { error: 'RATE_LIMITED', message: 'Too many requests' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (error instanceof BackupInsufficientResourcesError) {
    return new HttpException(
      { error: 'InsufficientResources', message: 'Insufficient backup capacity' },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
  if (error instanceof BackupHelperUnavailableError) {
    return new ServiceUnavailableException({
      error: 'BackupHelperUnavailable',
      message: 'Backup helper unavailable',
    });
  }
  if (error instanceof BackupDockerUnavailableError) {
    return new ServiceUnavailableException({
      error: 'DockerUnavailable',
      message: 'Docker daemon unreachable',
    });
  }
  if (error instanceof BackupStateUnavailableError) {
    return new ServiceUnavailableException({
      error: 'BackupStateUnavailable',
      message: 'Backup state temporarily unavailable',
    });
  }
  return error instanceof Error ? error : new Error('Backup operation failed');
};

@ApiTags('backups')
@Controller('servers/:serverId/backups')
@UseGuards(FilesystemsEnabledGuard)
export class BackupsController {
  constructor(private readonly backupsService: BackupsService) {}

  @ApiOperation({ summary: 'List backups for a server' })
  @ApiResponse({ status: 200 })
  @Get()
  async list(
    @Param() param: BackupServerParamDto,
    @Query() query: ListBackupsQueryDto,
    @Req() req: Request,
  ): Promise<{ data: BackupSummary[]; total: number }> {
    const user = this.extractUser(req);
    try {
      return await this.backupsService.list(
        { id: user.id, role: user.role },
        param.serverId,
        query.limit,
        query.offset,
      );
    } catch (error) {
      throw mapBackupHttpError(
        error instanceof Error ? error : new Error('Backup operation failed'),
      );
    }
  }

  @ApiOperation({ summary: 'Read one backup' })
  @ApiResponse({ status: 200 })
  @Get(':backupId')
  async get(@Param() param: BackupParamDto, @Req() req: Request): Promise<BackupSummary> {
    const user = this.extractUser(req);
    try {
      return await this.backupsService.get(
        { id: user.id, role: user.role },
        param.serverId,
        param.backupId,
      );
    } catch (error) {
      throw mapBackupHttpError(
        error instanceof Error ? error : new Error('Backup operation failed'),
      );
    }
  }

  @ApiOperation({ summary: 'Create a stopped-server backup' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({ status: 202 })
  @HttpCode(HttpStatus.ACCEPTED)
  @Post()
  async create(
    @Param() param: BackupServerParamDto,
    @Body() body: EmptyBackupBodyDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<{ backupId: string; status: string }> {
    res.setHeader('Cache-Control', 'no-store');
    if (idempotencyKey === undefined) throw new BackupValidationError();

    const user = this.extractUser(req);
    try {
      const created = await this.backupsService.create(
        { id: user.id, role: user.role },
        param.serverId,
        idempotencyKey,
        this.requestId(req),
      );
      res.setHeader('Location', `/api/servers/${param.serverId}/backups/${created.backupId}`);
      return { backupId: created.backupId, status: created.status };
    } catch (error) {
      throw mapBackupHttpError(
        error instanceof Error ? error : new Error('Backup operation failed'),
      );
    }
  }

  private requestId(req: Request): string | null {
    // SAFETY: requestIdMiddleware attaches requestId on the Express Request before this handler.
    const value = (req as RequestWithId).requestId ?? req.get('x-request-id') ?? null;
    if (value === null || value.length === 0 || value.length > 128) return null;
    return value;
  }

  private extractUser(req: Request): UserPayload {
    // SAFETY: JwtAuthGuard sets Express Request.user to UserPayload before this controller reads it.
    const user = req.user as UserPayload | undefined;
    if (!user) throw new UnauthorizedException();
    return user;
  }
}
