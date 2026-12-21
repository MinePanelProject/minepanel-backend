import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  RestoreArtifactUnavailableError,
  RestoreForbiddenError,
  RestoreIdempotencyConflictError,
  RestoreInProgressError,
  RestoreInsufficientResourcesError,
  RestoreNotFoundError,
  RestoreNotRollbackReadyError,
  RestoreRecoveryUnavailableError,
  RestoreStateUnavailableError,
  RestoreTargetNotStoppedError,
  RestoreUnsupportedProfileError,
  RestoreValidationError,
} from './backup.errors';
import { BackupParamDto, EmptyRestoreBodyDto, RestoreParamDto } from './backup-params.dto';
import { RestoreCreateFlagGuard } from './restore-create-flag.guard';
import { RestoreExecutionService } from './restore-execution.service';
import { type RestoreSummary, RestoresService } from './restores.service';

type UserPayload = { id: string; username: string; role: string; temporaryAuth?: boolean };

const mapRestoreError = (error: Error): Error => {
  if (error instanceof RestoreValidationError) {
    return new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
  if (error instanceof RestoreForbiddenError) return new ForbiddenException();
  if (error instanceof RestoreNotFoundError) return new NotFoundException();
  if (error instanceof RestoreTargetNotStoppedError) {
    return new ConflictException({
      error: 'RestoreTargetNotStopped',
      message: 'Restore target must be stopped',
    });
  }
  if (error instanceof RestoreUnsupportedProfileError) {
    return new ConflictException({
      error: 'RestoreUnsupportedProfile',
      message: 'Restore profile is unsupported',
    });
  }
  if (error instanceof RestoreInProgressError) {
    return new ConflictException({
      error: 'RestoreInProgress',
      message: 'A restore is in progress',
    });
  }
  if (error instanceof RestoreArtifactUnavailableError) {
    return new ConflictException({
      error: 'BackupArtifactUnavailable',
      message: 'Backup artifact is unavailable',
    });
  }
  if (error instanceof RestoreIdempotencyConflictError) {
    return new ConflictException({
      error: 'IdempotencyConflict',
      message: 'The idempotency key was reused for another backup',
    });
  }
  if (error instanceof RestoreNotRollbackReadyError) {
    return new ConflictException({
      error: 'RestoreNotRollbackReady',
      message: 'Restore is not in a rollback-ready phase',
    });
  }
  if (error instanceof RestoreInsufficientResourcesError) {
    return new HttpException(
      { error: 'InsufficientResources', message: 'Restore preflight failed' },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
  if (
    error instanceof RestoreStateUnavailableError ||
    error instanceof RestoreRecoveryUnavailableError
  ) {
    return new ServiceUnavailableException({
      error: 'RestoreStateUnavailable',
      message: 'Restore state is unavailable',
    });
  }
  return new ServiceUnavailableException({
    error: 'RestoreStateUnavailable',
    message: 'Restore state is unavailable',
  });
};

@ApiTags('restores')
@Controller('servers/:serverId')
export class RestoresController {
  constructor(
    private readonly restoresService: RestoresService,
    private readonly execution: RestoreExecutionService,
  ) {}

  @ApiOperation({ summary: 'Admit a stopped-server restore (preflight only)' })
  @ApiResponse({ status: 202 })
  @UseGuards(RestoreCreateFlagGuard)
  @Post('backups/:backupId/restore')
  async create(
    @Param() param: BackupParamDto,
    @Body() _body: EmptyRestoreBodyDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'status' | 'setHeader'>,
  ): Promise<{ restoreId: string; status: string }> {
    const user = this.extractUser(req);
    try {
      if (idempotencyKey === undefined) throw new RestoreValidationError();
      const result = await this.restoresService.create(
        { id: user.id, role: user.role },
        param.serverId,
        param.backupId,
        idempotencyKey,
      );
      res.status(HttpStatus.ACCEPTED);
      res.setHeader('Location', `/api/servers/${param.serverId}/restores/${result.restoreId}`);
      return result;
    } catch (error) {
      throw mapRestoreError(error instanceof Error ? error : new Error('Restore failed'));
    }
  }

  @ApiOperation({ summary: 'Read an exact restore operation' })
  @ApiResponse({ status: 200 })
  @Get('restores/:restoreId')
  async status(@Param() param: RestoreParamDto, @Req() req: Request): Promise<RestoreSummary> {
    const user = this.extractUser(req);
    try {
      return await this.restoresService.status(
        { id: user.id, role: user.role },
        param.serverId,
        param.restoreId,
      );
    } catch (error) {
      throw mapRestoreError(error instanceof Error ? error : new Error('Restore status failed'));
    }
  }

  @ApiOperation({ summary: 'Request rollback of an exact restore operation' })
  @ApiResponse({ status: 202 })
  @Post('restores/:restoreId/rollback')
  async rollback(
    @Param() param: RestoreParamDto,
    @Body() _body: EmptyRestoreBodyDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'status'>,
  ): Promise<{ restoreId: string; status: string }> {
    const user = this.extractUser(req);
    try {
      if (idempotencyKey === undefined) throw new RestoreValidationError();
      await this.restoresService.status(
        { id: user.id, role: user.role },
        param.serverId,
        param.restoreId,
      );
      const result = await this.execution.rollback(param.restoreId, user.id);
      res.status(HttpStatus.ACCEPTED);
      return result;
    } catch (error) {
      throw mapRestoreError(error instanceof Error ? error : new Error('Restore rollback failed'));
    }
  }

  @ApiOperation({ summary: 'Adopt a proved swapped restore for start' })
  @ApiResponse({ status: 202 })
  @Post('restores/:restoreId/approve-start')
  async approveStart(
    @Param() param: RestoreParamDto,
    @Body() _body: EmptyRestoreBodyDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'status'>,
  ): Promise<{ restoreId: string; status: string }> {
    const user = this.extractUser(req);
    try {
      if (idempotencyKey === undefined) throw new RestoreValidationError();
      await this.restoresService.status(
        { id: user.id, role: user.role },
        param.serverId,
        param.restoreId,
      );
      const result = await this.execution.approveStart(param.restoreId, user.id);
      res.status(HttpStatus.ACCEPTED);
      return result;
    } catch (error) {
      throw mapRestoreError(error instanceof Error ? error : new Error('Restore approval failed'));
    }
  }

  private extractUser(req: Request): UserPayload {
    // SAFETY: JwtAuthGuard guarantees the authenticated user payload attached by the token strategy.
    const user = (req as Request & { user?: UserPayload }).user;
    if (user === undefined) throw new ForbiddenException();
    return user;
  }
}
