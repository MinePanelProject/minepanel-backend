/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import { Controller, Get, Param, Req, Res, UseFilters } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ExtensionDomainError, extensionUnauthorized } from './extensions.errors';
import { type ExtensionsReadResult, ExtensionsService } from './extensions.service';
import { ExtensionsHttpFilter } from './extensions-http.filter';
import { ExtensionsReadBudget, normalizeExtensionSourceKey } from './extensions-read-budget';

type UserPayload = { id: string; username: string; role: string };

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

const ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['statusCode', 'error', 'message', 'details', 'requestId'],
  properties: {
    statusCode: { type: 'integer' },
    error: { type: 'string' },
    message: { type: 'string' },
    details: { type: 'object' },
    requestId: { type: 'string' },
  },
};

const errorResponse = (status: number, description: string) => ({
  status,
  description,
  schema: ERROR_SCHEMA,
});

const INVENTORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'version',
    'profile',
    'availability',
    'inventoryRevision',
    'items',
    'approvedReleases',
  ],
  properties: {
    version: { type: 'integer', enum: [1] },
    profile: { type: 'string', enum: ['paper', 'fabric'], nullable: true },
    availability: {
      type: 'string',
      enum: ['ready', 'not_enrolled', 'unsupported', 'busy', 'quarantined', 'unavailable'],
    },
    inventoryRevision: { type: 'string', nullable: true, pattern: '^[0-9a-f]{64}$' },
    items: {
      type: 'array',
      maxItems: 24,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['packageId', 'releaseId', 'state', 'rollback'],
        properties: {
          packageId: { type: 'string', format: 'uuid' },
          releaseId: { type: 'string', format: 'uuid' },
          state: { type: 'string', enum: ['enabled', 'disabled', 'removed'] },
          rollback: {
            type: 'object',
            nullable: true,
            additionalProperties: false,
            required: ['releaseId', 'enabled', 'backupId'],
            properties: {
              releaseId: { type: 'string', format: 'uuid' },
              enabled: { type: 'boolean' },
              backupId: { type: 'string', format: 'uuid' },
            },
          },
        },
      },
    },
    approvedReleases: {
      type: 'array',
      maxItems: 24,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['packageId', 'releaseId', 'version', 'bytes', 'requires', 'conflicts'],
        properties: {
          packageId: { type: 'string', format: 'uuid' },
          releaseId: { type: 'string', format: 'uuid' },
          version: { type: 'string', maxLength: 64 },
          bytes: { type: 'integer', minimum: 1, maximum: 33554432 },
          requires: { type: 'array', maxItems: 4, items: { type: 'string', format: 'uuid' } },
          conflicts: { type: 'array', maxItems: 4, items: { type: 'string', format: 'uuid' } },
        },
      },
    },
  },
};

const OPERATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['operationId', 'action', 'state', 'reason', 'createdAt', 'finishedAt'],
  properties: {
    operationId: { type: 'string', format: 'uuid' },
    action: {
      type: 'string',
      enum: ['install', 'update', 'enable', 'disable', 'remove', 'rollback'],
    },
    state: {
      type: 'string',
      enum: [
        'ADMITTED',
        'STAGED',
        'PUBLISH_INTENT',
        'RUNNING',
        'SUCCEEDED',
        'FAILED',
        'AMBIGUOUS',
        'RESOLVED',
      ],
    },
    reason: { type: 'string', nullable: true, maxLength: 64 },
    createdAt: { type: 'string', format: 'date-time' },
    finishedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const writeResult = (res: Response, result: ExtensionsReadResult): void => {
  res.statusCode = result.statusCode;
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  res.removeHeader('ETag');
  res.removeHeader('Last-Modified');
  res.end(result.body);
};

@ApiTags('extensions')
@ApiCookieAuth('access_token')
@Controller('servers/:id/extensions')
@UseFilters(ExtensionsHttpFilter)
export class ExtensionsController {
  constructor(
    private readonly extensionsService: ExtensionsService,
    private readonly readBudget: ExtensionsReadBudget,
  ) {}

  @ApiOperation({ summary: 'Read the bounded committed extension inventory and approved releases' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid', pattern: UUID_PATTERN } })
  @ApiResponse({
    status: 200,
    description: 'Bounded extension inventory',
    schema: INVENTORY_SCHEMA,
  })
  @ApiResponse(errorResponse(400, 'ValidationError'))
  @ApiResponse(errorResponse(401, 'UNAUTHORIZED'))
  @ApiResponse(errorResponse(403, 'FORBIDDEN'))
  @ApiResponse(errorResponse(404, 'NOT_FOUND'))
  @ApiResponse(errorResponse(412, 'ExtensionRevisionStale'))
  @ApiResponse(errorResponse(503, 'ExtensionUnavailable'))
  @Get()
  async inventory(
    @Param('id') serverId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const user = this.requireUser(req);
    this.chargeBudget(user.id, req, res);
    writeResult(res, await this.extensionsService.getInventory(user.id, serverId));
  }

  @ApiOperation({ summary: 'Read one extension operation owned by the same server and actor' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid', pattern: UUID_PATTERN } })
  @ApiParam({
    name: 'operationId',
    schema: { type: 'string', format: 'uuid', pattern: UUID_PATTERN },
  })
  @ApiResponse({ status: 200, description: 'Bounded operation status', schema: OPERATION_SCHEMA })
  @ApiResponse(errorResponse(400, 'ValidationError'))
  @ApiResponse(errorResponse(401, 'UNAUTHORIZED'))
  @ApiResponse(errorResponse(403, 'FORBIDDEN'))
  @ApiResponse(errorResponse(404, 'NOT_FOUND'))
  @ApiResponse(errorResponse(503, 'ExtensionUnavailable'))
  @Get('operations/:operationId')
  async operation(
    @Param('id') serverId: string,
    @Param('operationId') operationId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const user = this.requireUser(req);
    this.chargeBudget(user.id, req, res);
    writeResult(res, await this.extensionsService.getOperation(user.id, serverId, operationId));
  }

  private chargeBudget(userId: string, req: Request, res: Response): void {
    const hostKey = typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : 'unknown-host';
    const result = this.readBudget.charge(userId, hostKey, normalizeExtensionSourceKey(req.ip));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      throw new ExtensionDomainError(429, 'RATE_LIMITED', 'Too many requests');
    }
  }

  private requireUser(req: Request): UserPayload {
    const user = req.user as UserPayload | undefined;
    if (user === undefined) throw extensionUnauthorized();
    return user;
  }
}
