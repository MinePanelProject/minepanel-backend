/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion */
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  type CreateScheduleBody,
  type SchedulerPrincipal,
  SchedulerService,
} from './scheduler.service';

type UserPayload = { id: string; username: string; role: string };
const principal = (req: Request): SchedulerPrincipal => {
  // SAFETY: JwtAuthGuard attaches the verified access payload before this handler.
  const user = (req as Request & { user?: UserPayload }).user;
  if (user === undefined) throw new Error('unauthenticated');
  return { id: user.id, role: user.role };
};
const noStore = (res: Pick<Response, 'setHeader'>): void => {
  res.setHeader('Cache-Control', 'no-store');
};
const etag = (res: Pick<Response, 'setHeader'>, revision: number): void => {
  res.setHeader('ETag', `"${revision}"`);
};

@Controller('servers/:serverId/schedules')
export class SchedulerController {
  constructor(private readonly service: SchedulerService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Param('serverId') serverId: string,
    @Body() body: CreateScheduleBody,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    const result = (await this.service.create(principal(req), serverId, body, idempotencyKey)) as {
      revision: number;
    };
    etag(res, result.revision);
    return result;
  }

  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async list(
    @Param('serverId') serverId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    return { items: await this.service.list(principal(req), serverId) };
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  async preview(
    @Param('serverId') serverId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    return this.service.preview(principal(req), serverId, body);
  }

  @Get(':scheduleId')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async detail(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    const result = await this.service.detail(principal(req), serverId, scheduleId);
    etag(res, result.revision);
    return result;
  }

  @Patch(':scheduleId')
  async patch(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    const result = await this.service.patch(principal(req), serverId, scheduleId, body, ifMatch);
    etag(res, result.revision);
    return result;
  }

  @Delete(':scheduleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ): Promise<void> {
    noStore(res);
    await this.service.remove(principal(req), serverId, scheduleId, ifMatch);
  }

  @Post(':scheduleId/pause')
  @HttpCode(HttpStatus.OK)
  async pause(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    const result = await this.service.pause(principal(req), serverId, scheduleId, ifMatch);
    etag(res, result.revision);
    return result;
  }

  @Post(':scheduleId/resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    const result = await this.service.resume(principal(req), serverId, scheduleId, ifMatch);
    etag(res, result.revision);
    return result;
  }

  @Post(':scheduleId/run-now')
  @HttpCode(HttpStatus.ACCEPTED)
  async runNow(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    try {
      return await this.service.runNow(
        principal(req),
        serverId,
        scheduleId,
        ifMatch,
        idempotencyKey,
      );
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        res.setHeader('Retry-After', '60');
      }
      throw error;
    }
  }

  @Get(':scheduleId/runs')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async runs(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Query() query: { limit?: unknown; cursor?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    return this.service.runs(principal(req), serverId, scheduleId, query);
  }

  @Get(':scheduleId/runs/:runId')
  async runDetail(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Param('runId') runId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    return this.service.runDetail(principal(req), serverId, scheduleId, runId);
  }

  @Post(':scheduleId/runs/:runId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Param('serverId') serverId: string,
    @Param('scheduleId') scheduleId: string,
    @Param('runId') runId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    noStore(res);
    return this.service.cancel(principal(req), serverId, scheduleId, runId, ifMatch);
  }
}
