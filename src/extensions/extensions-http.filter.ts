/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

import { randomUUID } from 'node:crypto';
import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from 'src/common/request-id.middleware';
import { ExtensionDomainError } from './extensions.errors';

const STATUS_ERROR: Readonly<Record<number, string>> = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
});

const requestIdFor = (req: Request, res: Response): string => {
  const supplied = req.get(REQUEST_ID_HEADER);
  const requestId =
    typeof supplied === 'string' && REQUEST_ID_PATTERN.test(supplied) ? supplied : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
};

const writeEnvelope = (
  res: Response,
  statusCode: number,
  error: string,
  message: string,
  requestId: string,
): void => {
  const body = JSON.stringify({
    statusCode,
    error,
    message,
    details: {},
    requestId,
  });
  res.statusCode = statusCode;
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(body);
};

@Catch()
export class ExtensionsHttpFilter implements ExceptionFilter {
  catch(cause: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const res = context.getResponse<Response>();
    const req = context.getRequest<Request>();
    const requestId = requestIdFor(req, res);
    if (cause instanceof ExtensionDomainError) {
      if (cause.retryAfterSeconds !== undefined && cause.retryAfterSeconds > 0) {
        res.setHeader('Retry-After', String(cause.retryAfterSeconds));
      }
      writeEnvelope(res, cause.statusCode, cause.code, cause.publicMessage, requestId);
      return;
    }
    if (cause instanceof HttpException) {
      const status = cause.getStatus();
      if (status === 429 && res.getHeader('Retry-After') === undefined) {
        res.setHeader('Retry-After', '60');
      }
      if (status === 429) {
        writeEnvelope(res, 429, 'RATE_LIMITED', 'Too many requests', requestId);
        return;
      }
      const raw = cause.getResponse();
      let error = STATUS_ERROR[status] ?? (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'HTTP_ERROR');
      let message = status >= 500 ? 'Internal server error' : 'Request failed';
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const record = raw as { error?: unknown; message?: unknown };
        if (
          typeof record.error === 'string' &&
          /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(record.error)
        ) {
          error = record.error;
        }
        if (typeof record.message === 'string' && record.message.length <= 256) {
          message = record.message;
        }
      }
      writeEnvelope(res, status, error, message, requestId);
      return;
    }
    writeEnvelope(
      res,
      HttpStatus.INTERNAL_SERVER_ERROR,
      'INTERNAL_SERVER_ERROR',
      'Internal server error',
      requestId,
    );
  }
}
