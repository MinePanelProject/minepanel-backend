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
import type { Request, Response } from 'express';
import {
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

  @Get()
  async list(
    @Query() query: ListNotificationsQueryDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>,
  ) {
    this.noStore(res);
    return this.service.list(this.principal(req), query);
  }

  @Get('unread-count')
  async unread(@Req() req: Request, @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>) {
    this.noStore(res);
    return this.service.unreadCount(this.principal(req));
  }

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

  @Patch('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async readAll(@Req() req: Request, @Res({ passthrough: true }) res: Pick<Response, 'setHeader'>) {
    this.noStore(res);
    await this.service.markAll(this.principal(req));
  }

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
