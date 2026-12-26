/* eslint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { RequestWithId } from 'src/common/request-id.middleware';
import {
  OfflinePlayerRateLimitedException,
  offlineSessionInvalid,
  offlineValidation,
} from './offline-player-linking.errors';
import { parseConfirmRequest, parsePrepareRequest } from './offline-player-linking.proof';
import {
  type OfflineConfirmResponse,
  OfflinePlayerLinkingService,
  type OfflinePrepareResponse,
  type OfflineStatusResponse,
} from './offline-player-linking.service';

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

const CLAIM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['linkId', 'serverId', 'kind', 'name', 'offlineUuid', 'recordedAt'],
  properties: {
    linkId: { type: 'string', format: 'uuid' },
    serverId: { oneOf: [{ type: 'null' }, { type: 'string', format: 'uuid' }] },
    kind: { type: 'string', enum: ['offline_self_asserted'] },
    name: { type: 'string', pattern: '^[A-Za-z0-9_]{3,16}$' },
    offlineUuid: { type: 'string', format: 'uuid' },
    recordedAt: { type: 'string', format: 'date-time' },
  },
};

const STATUS_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['links', 'claimableServerIds', 'stepUp', 'totpRequired'],
  properties: {
    links: { type: 'array', maxItems: 32, items: CLAIM_SCHEMA },
    claimableServerIds: { type: 'array', maxItems: 32, items: { type: 'string', format: 'uuid' } },
    stepUp: { type: 'string', enum: ['password', 'google', 'unavailable'] },
    totpRequired: { type: 'boolean' },
  },
};

const PROPOSED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['serverId', 'name', 'offlineUuid', 'kind'],
  properties: {
    serverId: { type: 'string', format: 'uuid' },
    name: { type: 'string', pattern: '^[A-Za-z0-9_]{3,16}$' },
    offlineUuid: { type: 'string', format: 'uuid' },
    kind: { type: 'string', enum: ['offline_self_asserted'] },
  },
};

const PREPARE_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intentId', 'action', 'current', 'proposed', 'expiresAt', 'stepUp'],
  properties: {
    intentId: { type: 'string', format: 'uuid' },
    action: { type: 'string', enum: ['link', 'rename', 'unlink'] },
    current: { oneOf: [{ type: 'null' }, CLAIM_SCHEMA] },
    proposed: { oneOf: [{ type: 'null' }, PROPOSED_SCHEMA] },
    expiresAt: { type: 'string', format: 'date-time' },
    stepUp: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'totpRequired'],
      properties: {
        kind: { type: 'string', enum: ['password', 'google'] },
        totpRequired: { type: 'boolean' },
        nonce: { type: 'string', minLength: 43, maxLength: 43 },
      },
    },
  },
};

const CONFIRM_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['link'],
  properties: { link: CLAIM_SCHEMA },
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
  if (typeof id !== 'string' || id.length === 0) throw offlineSessionInvalid();
  return id;
};

const requestRefreshToken = (req: FeatureRequest): string | undefined => {
  const token = req.cookies?.refresh_token;
  return typeof token === 'string' ? token : undefined;
};

@ApiTags('offline-player-linking')
@ApiCookieAuth('access_token')
@Controller('me/offline-player-links')
export class OfflinePlayerLinkingController {
  constructor(private readonly service: OfflinePlayerLinkingService) {}

  @ApiOperation({
    summary:
      'Read own offline player UUID claims (access and refresh cookies required); self-asserted server-local claims only',
  })
  @ApiResponse({ status: 200, description: 'Own claims', schema: STATUS_RESPONSE_SCHEMA })
  @ApiResponse(
    errorResponse(
      403,
      'OfflinePlayerStepUpRequired — no local step-up factor is available (stepUp reports unavailable)',
    ),
  )
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'OfflinePlayerLinkStateUnavailable'))
  @HttpCode(HttpStatus.OK)
  @Get()
  async getStatus(
    @Req() req: FeatureRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OfflineStatusResponse> {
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
      'Prepare an offline claim link, rename or unlink intent (access and refresh cookies required); link and rename require effective claim intake',
  })
  @ApiResponse({
    status: 201,
    description: 'Intent staged with exact preview and step-up kind',
    schema: PREPARE_RESPONSE_SCHEMA,
  })
  @ApiResponse(
    errorResponse(404, 'OfflinePlayerLinkNotFound — missing or hidden server, or unknown own link'),
  )
  @ApiResponse(
    errorResponse(
      409,
      'OfflinePlayerLinkUnavailable — ineligible target or closed claim intake; OfflinePlayerLinkChanged — own stale or existing incarnation; OfflinePlayerLinkLimit — own 32-claim cap',
    ),
  )
  @HttpCode(HttpStatus.CREATED)
  @Post('prepare')
  async prepare(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OfflinePrepareResponse> {
    applyFeatureResponseHeaders(res);
    const parsed = parsePrepareRequest(body);
    if (parsed === null) throw offlineValidation();
    return this.withRetryAfter(res, () =>
      this.service.prepare(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
        parsed,
      ),
    );
  }

  @ApiOperation({
    summary:
      'Confirm the staged intent with live local step-up (access and refresh cookies required); commits staged values only and never accepts replacement values',
  })
  @ApiResponse({
    status: 200,
    description: 'Claim created or renamed from the staged intent',
    schema: CONFIRM_RESPONSE_SCHEMA,
  })
  @ApiResponse({ status: 204, description: 'Claim released (unlink)' })
  @ApiResponse(
    errorResponse(
      404,
      'OfflinePlayerLinkNotFound — unknown, foreign, expired or consumed intent; missing or hidden server',
    ),
  )
  @ApiResponse(
    errorResponse(
      409,
      'OfflinePlayerLinkChanged / OfflinePlayerLinkConflict / OfflinePlayerLinkUnavailable / OfflinePlayerLinkLimit',
    ),
  )
  @HttpCode(HttpStatus.OK)
  @Post('confirm')
  async confirm(
    @Req() req: FeatureRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OfflineConfirmResponse | undefined> {
    applyFeatureResponseHeaders(res);
    const parsed = parseConfirmRequest(body);
    if (parsed === null) throw offlineValidation();
    const result = await this.withRetryAfter(res, () =>
      this.service.confirm(
        requestUserId(req),
        requestRefreshToken(req),
        req.accessTokenExpiresAtMs,
        parsed,
      ),
    );
    if (result === null) {
      res.statusCode = HttpStatus.NO_CONTENT;
      return undefined;
    }
    return result;
  }

  private async withRetryAfter<T>(
    res: Pick<Response, 'setHeader'>,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof OfflinePlayerRateLimitedException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }
}
