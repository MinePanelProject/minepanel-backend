import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  EmailVerificationConfirmDto,
  ListNotificationsQueryDto,
  MarkReadDto,
  PutPreferencesDto,
  UnsubscribeDto,
} from './dto/notifications.dto';
import { type NotificationPrincipal, NotificationsService } from './notifications.service';

type UserPayload = { id: string; role: string };

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  private principal(req: Request): NotificationPrincipal {
    // SAFETY: JwtAuthGuard populates req.user with the authenticated access-token payload.
    const user = (req as Request & { user?: UserPayload }).user;
    return { id: user?.id ?? '', role: user?.role ?? '' };
  }

  private noStore(res: Pick<Response, 'setHeader'>): void {
    res.setHeader('Cache-Control', 'no-store');
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get()
  async list(
    @Query() query: ListNotificationsQueryDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    return this.service.list(this.principal(req), query);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('unread-count')
  async unread(@Req() req: Request, @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>) {
    this.noStore(res);
    return this.service.unreadCount(this.principal(req));
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('preferences')
  async preferences(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    const result = await this.service.preferences(this.principal(req));
    res.setHeader('ETag', `"${result.version}"`);
    return result;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Put('preferences')
  async putPreferences(
    @Body() dto: PutPreferencesDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    const result = await this.service.putPreferences(this.principal(req), ifMatch, dto);
    res.setHeader('ETag', `"${result.version}"`);
    return result;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Patch('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async readAll(@Req() req: Request, @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>) {
    this.noStore(res);
    await this.service.markAll(this.principal(req));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('unsubscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unsubscribe(
    @Body() dto: UnsubscribeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    await this.service.unsubscribe(this.principal(req), dto.channel);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('email/verification')
  @HttpCode(HttpStatus.ACCEPTED)
  async requestEmailVerification(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    await this.service.requestEmailVerification(this.principal(req));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('email/verification/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmEmailVerification(
    @Body() dto: EmailVerificationConfirmDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    await this.service.confirmEmailVerification(this.principal(req), dto.code);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Patch(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @Param('id') id: string,
    @Body() _dto: MarkReadDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    await this.service.markRead(this.principal(req), id);
  }
}
