import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

export class OfflinePlayerRateLimitedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ error: 'RATE_LIMITED', message: 'Too many requests' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export const offlineSessionInvalid = (): HttpException =>
  new UnauthorizedException({ error: 'OfflinePlayerSessionInvalid' });

export const offlineStepUpRequired = (): HttpException =>
  new ForbiddenException({ error: 'OfflinePlayerStepUpRequired' });

export const offlineLinkNotFound = (): HttpException =>
  new NotFoundException({ error: 'OfflinePlayerLinkNotFound' });

export const offlineLinkUnavailable = (): HttpException =>
  new ConflictException({ error: 'OfflinePlayerLinkUnavailable' });

export const offlineLinkChanged = (): HttpException =>
  new ConflictException({ error: 'OfflinePlayerLinkChanged' });

export const offlineLinkConflict = (): HttpException =>
  new ConflictException({ error: 'OfflinePlayerLinkConflict' });

export const offlineLinkLimit = (): HttpException =>
  new ConflictException({ error: 'OfflinePlayerLinkLimit' });

export const offlineStateUnavailable = (): HttpException =>
  new ServiceUnavailableException({ error: 'OfflinePlayerLinkStateUnavailable' });

export const offlineValidation = (): HttpException =>
  new BadRequestException({
    error: 'ValidationError',
    message: 'Invalid offline player linking request',
  });

export const offlineRateLimited = (retryAfterSeconds: number): OfflinePlayerRateLimitedException =>
  new OfflinePlayerRateLimitedException(Math.max(1, Math.ceil(retryAfterSeconds)));
