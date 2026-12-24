/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { PlayerReadError, type PlayerReadErrorReason } from './player-read.types';
import { PlayerReadBudgetExceededError } from './player-read-budget';

export interface PlayerReadHttpError {
  readonly statusCode: number;
  readonly error: string;
  readonly message: string;
  readonly retryAfter?: string;
}

const PLAYER_READ_ERROR_BY_REASON: Readonly<Record<PlayerReadErrorReason, PlayerReadHttpError>> =
  Object.freeze({
    flag_off: Object.freeze({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    }),
    not_found: Object.freeze({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' }),
    forbidden: Object.freeze({
      statusCode: 403,
      error: 'FORBIDDEN',
      message: 'Player read forbidden',
    }),
    session_expired: Object.freeze({
      statusCode: 401,
      error: 'UNAUTHORIZED',
      message: 'Authentication required',
    }),
    target_unavailable: Object.freeze({
      statusCode: 409,
      error: 'PlayerTargetUnavailable',
      message: 'Player target unavailable',
    }),
    target_changed: Object.freeze({
      statusCode: 409,
      error: 'PlayerTargetChanged',
      message: 'Player target changed',
    }),
    busy: Object.freeze({
      statusCode: 409,
      error: 'PlayerReadBusy',
      message: 'Player read busy',
    }),
    capacity: Object.freeze({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
    }),
    unsupported: Object.freeze({
      statusCode: 409,
      error: 'PlayerCapabilityUnsupported',
      message: 'Player read profile unsupported',
    }),
    unavailable: Object.freeze({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    }),
    timeout: Object.freeze({
      statusCode: 504,
      error: 'PlayerReadTimeout',
      message: 'Player read timed out',
    }),
    malformed: Object.freeze({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    }),
    enrollment_expired: Object.freeze({
      statusCode: 409,
      error: 'PlayerCapabilityUnsupported',
      message: 'Player read profile unsupported',
    }),
    enrollment_mismatch: Object.freeze({
      statusCode: 409,
      error: 'PlayerTargetChanged',
      message: 'Player target changed',
    }),
    enrollment_clock_untrusted: Object.freeze({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    }),
  });

const ACCOUNT_FORBIDDEN_CODES: ReadonlySet<string> = new Set([
  'AccountPending',
  'AccountBanned',
  'PasswordChangeRequired',
]);

const forbiddenCode = (exception: HttpException): string | null => {
  const response: unknown = exception.getResponse();
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(response, 'error');
  if (descriptor === undefined || !('value' in descriptor)) return null;
  const value = descriptor.value;
  if (typeof value !== 'string') return null;
  return ACCOUNT_FORBIDDEN_CODES.has(value) ? value : null;
};

export const mapPlayerReadErrorReason = (reason: PlayerReadErrorReason): PlayerReadHttpError =>
  PLAYER_READ_ERROR_BY_REASON[reason];

export const mapPlayerReadHttpException = (
  exception: unknown,
  existingRetryAfter?: string,
): PlayerReadHttpError => {
  if (exception instanceof PlayerReadBudgetExceededError) {
    return {
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      retryAfter: String(exception.retryAfterSeconds),
    };
  }
  if (exception instanceof PlayerReadError) return mapPlayerReadErrorReason(exception.reason);
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    if (status === 400) {
      return { statusCode: 400, error: 'BAD_REQUEST', message: 'Invalid player read request' };
    }
    if (status === 401) {
      return { statusCode: 401, error: 'UNAUTHORIZED', message: 'Authentication required' };
    }
    if (status === 403) {
      const code = forbiddenCode(exception);
      if (code !== null) {
        return { statusCode: 403, error: code, message: 'Player read forbidden' };
      }
      return { statusCode: 403, error: 'FORBIDDEN', message: 'Player read forbidden' };
    }
    if (status === 404) {
      return { statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' };
    }
    if (status === 429) {
      return {
        statusCode: 429,
        error: 'RATE_LIMITED',
        message: 'Too many requests',
        retryAfter: existingRetryAfter ?? '60',
      };
    }
  }
  return {
    statusCode: 503,
    error: 'PlayerReadUnavailable',
    message: 'Player state unavailable',
  };
};

const headerString = (value: number | string | string[] | undefined): string | undefined => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return value[0];
  return undefined;
};

/**
 * Route-scoped filter for the two Player Management GET handlers. Normalizes
 * guard/controller/service exceptions into the fixed read envelope, keeps
 * no-store, and never writes again after a response started. Raw errors never
 * reach the client or logs.
 */
@Catch()
export class PlayerReadHttpFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent || response.writableEnded || response.destroyed) {
      if (!response.writableEnded && !response.destroyed) response.destroy();
      return;
    }
    const existingRetryAfter = headerString(response.getHeader('Retry-After'));
    const mapped = mapPlayerReadHttpException(exception, existingRetryAfter);
    const body = JSON.stringify({
      statusCode: mapped.statusCode,
      error: mapped.error,
      message: mapped.message,
    });
    response.statusCode = mapped.statusCode;
    response.setHeader('Cache-Control', 'no-store');
    if (mapped.retryAfter !== undefined) {
      response.setHeader('Retry-After', mapped.retryAfter);
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
    response.end(body);
  }
}
