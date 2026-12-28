/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import { Controller, Param, Post, Req, Res, UseFilters } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { currentRequestId } from 'src/common/request-context';
import {
  extensionRateLimited,
  extensionUnauthorized,
  extensionValidation,
} from './extensions.errors';
import { ExtensionsHttpFilter } from './extensions-http.filter';
import { parseExtensionOperationRequest } from './extensions-operations.input';
import {
  type ExtensionsOperationAdmitResult,
  ExtensionsOperationsService,
} from './extensions-operations.service';
import { ExtensionsReadBudget, normalizeExtensionSourceKey } from './extensions-read-budget';

type UserPayload = { id: string; username: string; role: string };
type CookieRequest = Request & {
  cookies?: Record<string, string | undefined>;
  /** Verified access-token exp epoch-ms set by JwtAuthGuard. */
  accessTokenExpiresAtMs?: number;
};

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

const ADMIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['operationId', 'state'],
  properties: {
    operationId: { type: 'string', format: 'uuid' },
    state: { type: 'string' },
  },
};

const writeResult = (res: Response, result: ExtensionsOperationAdmitResult): void => {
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
export class ExtensionsOperationsController {
  constructor(
    private readonly operationsService: ExtensionsOperationsService,
    private readonly writeBudget: ExtensionsReadBudget,
  ) {}

  @ApiOperation({ summary: 'Admit one confirmed extension operation (flag-gated write path)' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid', pattern: UUID_PATTERN } })
  @ApiResponse({ status: 202, description: 'Operation admitted', schema: ADMIT_SCHEMA })
  @ApiResponse({ status: 200, description: 'Authorized exact replay', schema: ADMIT_SCHEMA })
  @ApiResponse(errorResponse(400, 'ValidationError'))
  @ApiResponse(errorResponse(401, 'UNAUTHORIZED'))
  @ApiResponse(errorResponse(403, 'FORBIDDEN'))
  @ApiResponse(errorResponse(404, 'NOT_FOUND'))
  @ApiResponse(errorResponse(409, 'ExtensionConflict'))
  @ApiResponse(errorResponse(412, 'ExtensionRevisionStale'))
  @ApiResponse(errorResponse(422, 'InsufficientResources'))
  @ApiResponse(errorResponse(429, 'RATE_LIMITED'))
  @ApiResponse(errorResponse(503, 'ExtensionUnavailable'))
  @Post('operations')
  async admit(
    @Param('id') serverId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const user = this.requireUser(req);
    const request = parseExtensionOperationRequest(req.headers, req.body);
    if (request === null) throw extensionValidation();
    this.chargeBudget(user.id, req, res);
    const cookieRequest = req as CookieRequest;
    const refreshToken = cookieRequest.cookies?.refresh_token;
    const result = await this.operationsService.admit({
      serverId,
      userId: user.id,
      request,
      refreshToken,
      accessTokenExpiresAtMs: cookieRequest.accessTokenExpiresAtMs,
      requestId: currentRequestId(),
    });
    writeResult(res, result);
  }

  private chargeBudget(userId: string, req: Request, res: Response): void {
    const hostKey = typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : 'unknown-host';
    const result = this.writeBudget.chargeWrite(
      userId,
      hostKey,
      normalizeExtensionSourceKey(req.ip),
    );
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      throw extensionRateLimited(result.retryAfterSeconds);
    }
  }

  private requireUser(req: Request): UserPayload {
    const user = req.user as UserPayload | undefined;
    if (user === undefined) throw extensionUnauthorized();
    return user;
  }
}
