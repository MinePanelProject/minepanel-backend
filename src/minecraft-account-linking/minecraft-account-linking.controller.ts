/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { RequestWithId } from 'src/common/request-id.middleware';
import {
  MinecraftRateLimitedException,
  minecraftSessionInvalid,
  minecraftValidation,
} from './minecraft-account-linking.errors';
import { parseGoogleChallengeRequest, parseUnlinkRequest } from './minecraft-account-linking.proof';
import {
  MinecraftAccountLinkingService,
  type MinecraftGoogleChallengeResponse,
  type MinecraftStatusResponse,
} from './minecraft-account-linking.service';

interface FeatureUser {
  id: string;
}

type FeatureRequest = RequestWithId & {
  user?: FeatureUser;
  cookies?: { refresh_token?: unknown };
  accessTokenExpiresAtMs?: number;
};

const ERROR_ENVELOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['statusCode', 'error', 'message'],
  properties: {
    statusCode: { type: 'integer' },
    error: { type: 'string' },
    message: { type: 'string' },
  },
};

const STATUS_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['link', 'stepUp', 'totpRequired'],
  properties: {
    link: {
      oneOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['linkId', 'provider', 'uuid', 'name', 'linkedAt', 'verifiedAt'],
          properties: {
            linkId: { type: 'string', format: 'uuid' },
            provider: { type: 'string', enum: ['microsoft_java'] },
            uuid: { type: 'string', format: 'uuid' },
            name: { type: 'string', pattern: '^[A-Za-z0-9_]{3,16}$' },
            linkedAt: { type: 'string', format: 'date-time' },
            verifiedAt: { type: 'string', format: 'date-time' },
          },
        },
      ],
    },
    stepUp: { type: 'string', enum: ['password', 'google', 'unavailable'] },
    totpRequired: { type: 'boolean' },
  },
};

const CHALLENGE_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['nonce', 'expiresAt'],
  properties: {
    nonce: { type: 'string', minLength: 43, maxLength: 43 },
    expiresAt: { type: 'string', format: 'date-time' },
  },
};

const errorResponse = (status: number, description: string) => ({
  status,
  description,
  schema: ERROR_ENVELOPE_SCHEMA,
});

const applyFeatureResponseHeaders = (res: Pick<Response, 'setHeader'>): void => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

const requestUserId = (req: FeatureRequest): string => {
  const id = req.user?.id;
  if (typeof id !== 'string' || id.length === 0) throw minecraftSessionInvalid();
  return id;
};

const requestRefreshToken = (req: FeatureRequest): string | undefined => {
  const token = req.cookies?.refresh_token;
  return typeof token === 'string' ? token : undefined;
};

const requestSourceIp = (req: Request): string | undefined =>
  req.ip ?? req.socket?.remoteAddress ?? undefined;

@ApiTags('minecraft-account-linking')
@ApiCookieAuth('access_token')
@Controller('me/minecraft-account')
export class MinecraftAccountLinkingController {
  constructor(private readonly service: MinecraftAccountLinkingService) {}

  @ApiOperation({
    summary:
      'Read own Microsoft Minecraft account link status (access and refresh cookies required)',
  })
  @ApiResponse({ status: 200, description: 'Own link state', schema: STATUS_RESPONSE_SCHEMA })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid — missing or rotated refresh session'))
  @ApiResponse(errorResponse(403, 'Account or recovery blocked'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable'))
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Get()
  async getStatus(
    @Req() req: FeatureRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MinecraftStatusResponse> {
    applyFeatureResponseHeaders(res);
    return this.withRetryAfter(res, () =>
      this.service.getStatus(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
      ),
    );
  }

  @ApiOperation({
    summary:
      'Create a fresh Google step-up nonce for unlink (passwordless accounts; confirm arm unavailable in Gate A)',
  })
  @ApiResponse({
    status: 201,
    description: 'Step-up nonce bound to user, refresh session, action and link incarnation',
    schema: CHALLENGE_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'MinecraftStepUpRequired — proof method not available'))
  @ApiResponse(errorResponse(409, 'MinecraftLinkChanged — link incarnation mismatch'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable'))
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @Post('step-up/google/challenge')
  async createGoogleChallenge(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MinecraftGoogleChallengeResponse> {
    applyFeatureResponseHeaders(res);
    const parsed = parseGoogleChallengeRequest(body);
    if (parsed === null) throw minecraftValidation();
    return this.withRetryAfter(res, () =>
      this.service.createGoogleStepUp(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
        requestSourceIp(req),
        parsed,
      ),
    );
  }

  @ApiOperation({
    summary:
      'Remove own Microsoft Minecraft account link with local step-up and exact link incarnation',
  })
  @ApiResponse({ status: 204, description: 'Link removed or no current link' })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'MinecraftStepUpRequired — local proof failed or unavailable'))
  @ApiResponse(errorResponse(409, 'MinecraftLinkChanged — link incarnation mismatch'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable'))
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('unlink')
  async unlink(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    applyFeatureResponseHeaders(res);
    const parsed = parseUnlinkRequest(body);
    if (parsed === null) throw minecraftValidation();
    await this.withRetryAfter(res, () =>
      this.service.unlink(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
        requestSourceIp(req),
        parsed,
      ),
    );
  }

  private async withRetryAfter<T>(
    res: Pick<Response, 'setHeader'>,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MinecraftRateLimitedException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }
}
