/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-returns, anti-slop/no-conditional-empty-object-spread, anti-slop/no-unsafe-dictionary-type */
import {
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  PayloadTooLargeException,
  PreconditionFailedException,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  UseGuards,
} from '@nestjs/common';

type OperationView = {
  operationId: string;
  kind: string;
  status: string;
  reason: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  entry?: { name: string; sizeBytes: number; etag: string };
};

import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  ConsoleSessionInvalidError,
  ConsoleStreamStateUnavailableError,
} from 'src/realtime/realtime.errors';
import {
  FileBusyError,
  FileCreateService,
  FileExistsConflictError,
  FileForbiddenError,
  FileHelperUnavailableError,
  FileIdempotencyConflictError,
  FileNotFoundError,
  FilePreconditionFailedError,
  FilePreconditionRequiredError,
  FileQuotaExceededError,
  FileRangeNotSatisfiableError,
  FileRateLimitedError,
  FileTargetDriftError,
  FileTooLargeError,
  FileUnsupportedMediaError,
  FileValidationError,
} from './file-create.service';
import { FileManagerEnabledGuard } from './file-manager-enabled.guard';
import { FileWritesEnabledGuard } from './file-writes-enabled.guard';

type UserPayload = { id: string; username: string; role: string };

export const mapError = (error: Error): Error => {
  if (error instanceof FileValidationError) {
    return new BadRequestException({ error: 'ValidationError', message: 'Validation failed' });
  }
  if (error instanceof FileTooLargeError) {
    return new PayloadTooLargeException({ error: 'FileTooLarge', message: 'File exceeds 4 MiB' });
  }
  if (error instanceof FilePreconditionRequiredError) {
    return new HttpException({ error: 'PreconditionRequired' }, HttpStatus.PRECONDITION_REQUIRED);
  }
  if (error instanceof FileQuotaExceededError) {
    return new HttpException({ error: 'InsufficientQuota' }, HttpStatus.UNPROCESSABLE_ENTITY);
  }
  if (error instanceof FileRateLimitedError) {
    return new HttpException({ error: 'TooManyRequests' }, HttpStatus.TOO_MANY_REQUESTS);
  }
  if (error instanceof FileUnsupportedMediaError) {
    return new UnsupportedMediaTypeException({ error: 'UnsupportedMedia' });
  }
  if (error instanceof FileExistsConflictError) {
    return new PreconditionFailedException({ error: 'FileExists' });
  }
  if (error instanceof FilePreconditionFailedError) {
    return new PreconditionFailedException({ error: 'PreconditionFailed' });
  }
  if (error instanceof FileRangeNotSatisfiableError) {
    return new HttpException(
      { error: 'RangeNotSatisfiable' },
      HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
    );
  }
  if (error instanceof HttpException) return error;
  if (error instanceof FileForbiddenError) return new ForbiddenException();
  if (error instanceof FileNotFoundError) return new NotFoundException();
  if (error instanceof FileBusyError) {
    return new ConflictException({ error: 'FileOperationBusy', message: 'File operation busy' });
  }
  if (error instanceof FileIdempotencyConflictError) {
    return new ConflictException({
      error: 'IdempotencyConflict',
      message: 'Idempotency key was reused for another intent',
    });
  }
  if (error instanceof ConsoleSessionInvalidError) {
    return new UnauthorizedException({ error: 'SessionInvalid', message: 'Session is invalid' });
  }
  if (error instanceof ConsoleStreamStateUnavailableError) {
    return new ServiceUnavailableException({ error: 'SessionStateUnavailable' });
  }
  if (error instanceof FileTargetDriftError) {
    return new ServiceUnavailableException({ error: 'TargetDrift', message: 'Target drifted' });
  }
  if (error instanceof FileHelperUnavailableError) {
    return new ServiceUnavailableException({
      error: 'FileHelperUnavailable',
      message: 'Files helper is unavailable',
    });
  }
  return new ServiceUnavailableException({
    error: 'FileOperationUnavailable',
    message: 'File operation unavailable',
  });
};

@Controller('servers/:serverId/files')
@UseGuards(FileWritesEnabledGuard)
export class FilesController {
  constructor(private readonly service: FileCreateService) {}

  @Get('entries')
  @UseGuards(FileManagerEnabledGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async entries(
    @Param('serverId') serverId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    res.setHeader('Cache-Control', 'no-store, private');
    try {
      const cookies = (req as Request & { cookies?: Record<string, string | undefined> }).cookies;
      return await this.service.listEntries(
        this.extractUser(req).id,
        serverId,
        req,
        cookies?.refresh_token,
      );
    } catch (error) {
      if (error instanceof FileRateLimitedError)
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      throw mapError(error instanceof Error ? error : new Error('file operation failed'));
    }
  }

  @Get('entry')
  @UseGuards(FileManagerEnabledGuard)
  async entry(
    @Param('serverId') serverId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    res.setHeader('Cache-Control', 'no-store, private');
    try {
      const cookies = (req as Request & { cookies?: Record<string, string | undefined> }).cookies;
      const result = await this.service.readEntry(
        this.extractUser(req).id,
        serverId,
        headers,
        req,
        cookies?.refresh_token,
      );
      const entry = result['entry'] as { etag?: string } | undefined;
      if (entry?.etag !== undefined) res.setHeader('ETag', entry.etag);
      return result;
    } catch (error) {
      if (error instanceof FileRateLimitedError)
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      throw mapError(error instanceof Error ? error : new Error('file operation failed'));
    }
  }

  @Get('content')
  @UseGuards(FileManagerEnabledGuard)
  async content(
    @Param('serverId') serverId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // SAFETY: cookie-parser attaches the cookies dictionary before this handler.
    const cookies = (req as Request & { cookies?: Record<string, string | undefined> }).cookies;
    try {
      await this.service.streamContent(
        this.extractUser(req).id,
        serverId,
        headers,
        req,
        res,
        cookies?.refresh_token,
      );
    } catch (error) {
      if (error instanceof FileRateLimitedError)
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      const mapped = mapError(error instanceof Error ? error : new Error('file operation failed'));
      const status = mapped instanceof HttpException ? mapped.getStatus() : 503;
      const body =
        mapped instanceof HttpException
          ? mapped.getResponse()
          : { error: 'FileOperationUnavailable' };
      res.status(status).json(body);
    }
  }

  @Delete('entry')
  @UseGuards(FileManagerEnabledGuard)
  async remove(
    @Param('serverId') serverId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'status' | 'setHeader'>,
  ) {
    // SAFETY: cookie-parser attaches the cookies dictionary before this handler.
    const cookies = (req as Request & { cookies?: Record<string, string | undefined> }).cookies;
    if (
      headers['transfer-encoding'] !== undefined ||
      (headers['content-length'] !== undefined && headers['content-length'] !== '0') ||
      headers['content-type'] !== undefined ||
      headers['content-encoding'] !== undefined ||
      Object.keys(req.query).length > 0
    ) {
      throw mapError(new FileValidationError());
    }
    try {
      const result = await this.service.deleteEntry(
        this.extractUser(req).id,
        serverId,
        headers,
        req,
        cookies?.refresh_token,
      );
      if (result.status === 'SUCCEEDED') res.status(200);
      else {
        res.status(202);
        res.setHeader(
          'Location',
          `/api/servers/${serverId}/files/operations/${result.operationId}`,
        );
      }
      return result;
    } catch (error) {
      if (error instanceof FileRateLimitedError)
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      throw mapError(error instanceof Error ? error : new Error('file operation failed'));
    }
  }

  @Put('content')
  async create(
    @Param('serverId') serverId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Query() query: Record<string, string>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'status' | 'setHeader'>,
  ): Promise<{
    operationId: string;
    status: string;
    entry?: { name: string; sizeBytes: number; etag: string };
  }> {
    const user = this.extractUser(req);
    // SAFETY: cookie-parser attaches the cookies dictionary before this handler.
    const cookies = (req as Request & { cookies?: Record<string, string | undefined> }).cookies;
    try {
      const result = await this.service.create(
        user.id,
        serverId,
        headers,
        query,
        req,
        cookies?.refresh_token,
      );
      if (result.status === 'SUCCEEDED') {
        res.status(result.kind === 'CREATE' ? 201 : 200);
      } else {
        res.status(202);
        res.setHeader(
          'Location',
          `/api/servers/${serverId}/files/operations/${result.operationId}`,
        );
      }
      return result;
    } catch (error) {
      if (error instanceof FileRateLimitedError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw mapError(error instanceof Error ? error : new Error('file operation failed'));
    }
  }

  @Get('operations/:operationId')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async get(
    @Param('serverId') serverId: string,
    @Param('operationId') operationId: string,
    @Req() req: Request,
  ): Promise<OperationView> {
    const user = this.extractUser(req);
    try {
      return await this.service.get(user.id, serverId, operationId);
    } catch (error) {
      throw mapError(error instanceof Error ? error : new Error('file operation failed'));
    }
  }

  private extractUser(req: Request): UserPayload {
    // SAFETY: JwtAuthGuard guarantees the authenticated user payload attached by the token strategy.
    const user = (req as Request & { user?: UserPayload }).user;
    if (user === undefined) throw new UnauthorizedException();
    return user;
  }
}
