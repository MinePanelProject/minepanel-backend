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

export class MinecraftRateLimitedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ error: 'RATE_LIMITED', message: 'Too many requests' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export const minecraftSessionInvalid = (): HttpException =>
  new UnauthorizedException({ error: 'MinecraftSessionInvalid' });

export const minecraftStepUpRequired = (): HttpException =>
  new ForbiddenException({ error: 'MinecraftStepUpRequired' });

export const minecraftAttemptNotFound = (): HttpException =>
  new NotFoundException({ error: 'MinecraftLinkAttemptNotFound' });

export const minecraftLinkConflict = (): HttpException =>
  new ConflictException({ error: 'MinecraftLinkConflict' });

export const minecraftLinkChanged = (): HttpException =>
  new ConflictException({ error: 'MinecraftLinkChanged' });

export const minecraftProfileUnavailable = (): HttpException =>
  new HttpException({ error: 'MinecraftProfileUnavailable' }, HttpStatus.UNPROCESSABLE_ENTITY);

export const minecraftConsentNotGranted = (): HttpException =>
  new HttpException({ error: 'MinecraftConsentNotGranted' }, HttpStatus.UNPROCESSABLE_ENTITY);

export const minecraftUnavailable = (): HttpException =>
  new ServiceUnavailableException({ error: 'MinecraftLinkUnavailable' });

export const minecraftValidation = (): HttpException =>
  new BadRequestException({
    error: 'ValidationError',
    message: 'Invalid minecraft account linking request',
  });

export const minecraftCallbackInvalid = (): HttpException =>
  new BadRequestException({
    error: 'MinecraftCallbackInvalid',
    message: 'Minecraft callback invalid',
  });

export const minecraftRateLimited = (retryAfterSeconds: number): MinecraftRateLimitedException =>
  new MinecraftRateLimitedException(Math.max(1, Math.ceil(retryAfterSeconds)));
