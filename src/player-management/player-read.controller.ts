/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { BadRequestException, Controller, Get, Param, Req, Res, UseFilters } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  type ApiResponseOptions,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { PlayerReadService } from './player-read.service';
import {
  PLAYER_READ_MAX_ENVELOPE_BYTES,
  PlayerReadError,
  type PlayerReadOperation,
  type PlayerReadReleaseSink,
} from './player-read.types';
import { PlayerReadBudget, PlayerReadBudgetExceededError } from './player-read-budget';
import { isCanonicalPlayerReadUuid, PLAYER_READ_CANONICAL_UUID_PATTERN } from './player-read-http';
import { PlayerReadHttpFilter } from './player-read-http.filter';

const PLAYER_NAME_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 16,
  pattern: '^[A-Za-z0-9_]{1,16}$',
};

const PLAYERS_ARRAY_SCHEMA = {
  type: 'array',
  maxItems: 128,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: PLAYER_NAME_SCHEMA,
    },
  },
};

const ROSTER_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['count', 'maxPlayers', 'players', 'observedAt'],
  properties: {
    count: { type: 'integer', minimum: 0, maximum: 128 },
    maxPlayers: { type: 'integer', minimum: 1, maximum: 128 },
    players: PLAYERS_ARRAY_SCHEMA,
    observedAt: { type: 'string', format: 'date-time' },
  },
};

const WHITELIST_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['players', 'observedAt'],
  properties: {
    players: PLAYERS_ARRAY_SCHEMA,
    observedAt: { type: 'string', format: 'date-time' },
  },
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

const errorResponse = (status: number, description: string): ApiResponseOptions => ({
  status,
  description,
  schema: ERROR_ENVELOPE_SCHEMA,
});

@ApiTags('player-management')
@ApiCookieAuth('access_token')
@Controller('servers/:id/player-management')
@UseFilters(PlayerReadHttpFilter)
export class PlayerReadController {
  constructor(
    private readonly playerReadService: PlayerReadService,
    private readonly playerReadBudget: PlayerReadBudget,
  ) {}

  @ApiOperation({ summary: 'Read the current bounded player roster snapshot' })
  @ApiParam({
    name: 'id',
    description: 'Canonical lower-case server UUID',
    schema: { type: 'string', format: 'uuid', pattern: PLAYER_READ_CANONICAL_UUID_PATTERN.source },
  })
  @ApiResponse({
    status: 200,
    description: 'Bounded roster snapshot observed at the producer boundary',
    schema: ROSTER_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'BAD_REQUEST — Invalid player read request'))
  @ApiResponse(errorResponse(401, 'UNAUTHORIZED — Authentication required'))
  @ApiResponse(errorResponse(403, 'FORBIDDEN — Player read forbidden'))
  @ApiResponse(errorResponse(404, 'NOT_FOUND — Not Found'))
  @ApiResponse(errorResponse(409, 'Player target unavailable, changed, unsupported or busy'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'PlayerReadUnavailable — Player state unavailable'))
  @ApiResponse(errorResponse(504, 'PlayerReadTimeout — Player read timed out'))
  @Get('online')
  async online(
    @Param('id') serverId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.execute(Object.freeze({ kind: 'roster.list' }), serverId, req, res);
  }

  @ApiOperation({ summary: 'Read the current bounded whitelist membership snapshot' })
  @ApiParam({
    name: 'id',
    description: 'Canonical lower-case server UUID',
    schema: { type: 'string', format: 'uuid', pattern: PLAYER_READ_CANONICAL_UUID_PATTERN.source },
  })
  @ApiResponse({
    status: 200,
    description: 'Bounded whitelist membership snapshot observed at the producer boundary',
    schema: WHITELIST_RESPONSE_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'BAD_REQUEST — Invalid player read request'))
  @ApiResponse(errorResponse(401, 'UNAUTHORIZED — Authentication required'))
  @ApiResponse(errorResponse(403, 'FORBIDDEN — Player read forbidden'))
  @ApiResponse(errorResponse(404, 'NOT_FOUND — Not Found'))
  @ApiResponse(errorResponse(409, 'Player target unavailable, changed, unsupported or busy'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED — Too many requests'))
  @ApiResponse(errorResponse(503, 'PlayerReadUnavailable — Player state unavailable'))
  @ApiResponse(errorResponse(504, 'PlayerReadTimeout — Player read timed out'))
  @Get('whitelist')
  async whitelist(
    @Param('id') serverId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.execute(Object.freeze({ kind: 'whitelist.list' }), serverId, req, res);
  }

  private async execute(
    operation: PlayerReadOperation,
    serverId: string,
    req: Request,
    res: Response,
  ): Promise<void> {
    if (!isCanonicalPlayerReadUuid(serverId)) throw new BadRequestException();
    const user = req.user;
    if (user === undefined) throw new PlayerReadError('session_expired');
    const hostKey = typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : 'unknown-host';
    const budget = this.playerReadBudget.charge(user.id, hostKey);
    if (!budget.allowed) throw new PlayerReadBudgetExceededError(budget.retryAfterSeconds);
    const abortController = new AbortController();
    const abortOnDisconnect = (): void => {
      if (!abortController.signal.aborted) abortController.abort('client_disconnect');
    };
    const onRequestAborted = (): void => abortOnDisconnect();
    const onResponseClose = (): void => {
      if (!res.writableEnded) abortOnDisconnect();
    };
    req.once('aborted', onRequestAborted);
    res.once('close', onResponseClose);
    if (req.aborted) abortOnDisconnect();
    let released = false;
    const release: PlayerReadReleaseSink = (prepared) => {
      if (released) throw new Error('duplicate player read release');
      if (abortController.signal.aborted || res.destroyed || res.headersSent || res.writableEnded) {
        throw new Error('player read response unavailable');
      }
      const body = Buffer.from(prepared.body, 'utf8');
      if (
        prepared.kind !== operation.kind ||
        prepared.byteLength !== body.byteLength ||
        body.byteLength > PLAYER_READ_MAX_ENVELOPE_BYTES
      ) {
        throw new Error('invalid prepared player read response');
      }
      released = true;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(body.byteLength));
      res.setHeader('Cache-Control', 'no-store');
      res.removeHeader('ETag');
      res.removeHeader('Last-Modified');
      res.end(body);
    };
    try {
      await this.playerReadService.executePlayerRead(
        { userId: user.id, accessExpiresAtEpochMs: req.accessTokenExpiresAtMs },
        serverId,
        operation,
        { signal: abortController.signal, release },
      );
    } finally {
      req.removeListener('aborted', onRequestAborted);
      res.removeListener('close', onResponseClose);
    }
  }
}
