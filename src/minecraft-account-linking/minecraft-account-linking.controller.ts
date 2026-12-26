/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiExcludeEndpoint,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from 'src/common/decorators/public.decorator';
import type { RequestWithId } from 'src/common/request-id.middleware';
import {
  MinecraftRateLimitedException,
  minecraftSessionInvalid,
  minecraftValidation,
} from './minecraft-account-linking.errors';
import {
  parseConfirmRequest,
  parseGoogleChallengeRequest,
  parsePreviewRequest,
  parseStartRequest,
  parseUnlinkRequest,
} from './minecraft-account-linking.proof';
import {
  MinecraftAccountLinkingService,
  type MinecraftCallbackResponse,
  type MinecraftConfirmResponse,
  type MinecraftGoogleChallengeResponse,
  type MinecraftPreviewResponse,
  type MinecraftStartResponse,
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

const LINK_SCHEMA = {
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
};

const STATUS_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['link', 'stepUp', 'totpRequired'],
  properties: {
    link: { oneOf: [{ type: 'null' }, LINK_SCHEMA] },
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

const START_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['attemptId', 'authorizationUrl', 'expiresAt'],
  properties: {
    attemptId: { type: 'string', format: 'uuid' },
    authorizationUrl: { type: 'string', format: 'uri' },
    expiresAt: { type: 'string', format: 'date-time' },
  },
};

const PREVIEW_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['attemptId', 'profile', 'verifiedAt', 'expiresAt'],
  properties: {
    attemptId: { type: 'string', format: 'uuid' },
    profile: {
      type: 'object',
      additionalProperties: false,
      required: ['uuid', 'name'],
      properties: {
        uuid: { type: 'string', format: 'uuid' },
        name: { type: 'string', pattern: '^[A-Za-z0-9_]{3,16}$' },
      },
    },
    verifiedAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
  },
};

const CONFIRM_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['link'],
  properties: { link: LINK_SCHEMA },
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

const requestRawQuery = (req: Request): string => {
  const rawUrl =
    typeof req.originalUrl === 'string' && req.originalUrl.length > 0 ? req.originalUrl : req.url;
  const queryIndex = typeof rawUrl === 'string' ? rawUrl.indexOf('?') : -1;
  return queryIndex === -1 ? '' : (rawUrl ?? '').slice(queryIndex + 1);
};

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
      'Start a Microsoft Minecraft account proof attempt (access and refresh cookies required)',
  })
  @ApiResponse({
    status: 201,
    description: 'Attempt created with pinned Microsoft authorization URL',
    schema: START_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'Account or recovery blocked'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable — provider unavailable or disabled'))
  @HttpCode(HttpStatus.CREATED)
  @Post('start')
  async start(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MinecraftStartResponse> {
    applyFeatureResponseHeaders(res);
    if (!parseStartRequest(body)) throw minecraftValidation();
    return this.withRetryAfter(res, () =>
      this.service.start(requestUserId(req), requestRefreshToken(req), req.accessTokenExpiresAtMs),
    );
  }

  @Public()
  @ApiExcludeEndpoint()
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @Get('callback')
  async callback(
    @Req() req: FeatureRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    applyFeatureResponseHeaders(res);
    let result: MinecraftCallbackResponse;
    try {
      result = await this.service.callback(requestRawQuery(req), requestSourceIp(req));
    } catch (error) {
      if (error instanceof MinecraftRateLimitedException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
    res.statusCode = HttpStatus.SEE_OTHER;
    res.setHeader('Location', result.redirectUrl);
  }

  @ApiOperation({
    summary: 'Preview the server-verified Java profile bound to a return receipt',
  })
  @ApiResponse({
    status: 200,
    description: 'Staged verified profile',
    schema: PREVIEW_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'Account or recovery blocked'))
  @ApiResponse(
    errorResponse(
      404,
      'MinecraftLinkAttemptNotFound — wrong user, session, expired or unknown receipt',
    ),
  )
  @ApiResponse(errorResponse(409, 'MinecraftLinkChanged — link incarnation changed'))
  @ApiResponse(errorResponse(422, 'MinecraftProfileUnavailable / MinecraftConsentNotGranted'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable'))
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('preview')
  async preview(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MinecraftPreviewResponse> {
    applyFeatureResponseHeaders(res);
    const parsed = parsePreviewRequest(body);
    if (parsed === null) throw minecraftValidation();
    return this.withRetryAfter(res, () =>
      this.service.preview(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
        parsed,
      ),
    );
  }

  @ApiOperation({
    summary:
      'Create a fresh Google step-up nonce for confirm or unlink (passwordless accounts only)',
  })
  @ApiResponse({
    status: 201,
    description: 'Step-up nonce bound to user, refresh session, action and target',
    schema: CHALLENGE_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'MinecraftStepUpRequired — proof method not available'))
  @ApiResponse(errorResponse(404, 'MinecraftLinkAttemptNotFound'))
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
      'Confirm the previewed Microsoft Minecraft profile with fresh local step-up and exact receipt binding',
  })
  @ApiResponse({
    status: 200,
    description: 'Link created or reverified',
    schema: CONFIRM_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError — invalid request'))
  @ApiResponse(errorResponse(401, 'MinecraftSessionInvalid'))
  @ApiResponse(errorResponse(403, 'MinecraftStepUpRequired — local proof failed or unavailable'))
  @ApiResponse(errorResponse(404, 'MinecraftLinkAttemptNotFound — unknown, expired or used proof'))
  @ApiResponse(errorResponse(409, 'MinecraftLinkConflict / MinecraftLinkChanged'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'MinecraftLinkUnavailable'))
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('confirm')
  async confirm(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MinecraftConfirmResponse> {
    applyFeatureResponseHeaders(res);
    const parsed = parseConfirmRequest(body);
    if (parsed === null) throw minecraftValidation();
    return this.withRetryAfter(res, () =>
      this.service.confirm(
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
