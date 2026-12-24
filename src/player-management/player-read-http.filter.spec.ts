/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import {
  type ArgumentsHost,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { PlayerReadError, type PlayerReadErrorReason } from './player-read.types';
import { PlayerReadBudgetExceededError } from './player-read-budget';
import {
  mapPlayerReadErrorReason,
  mapPlayerReadHttpException,
  PlayerReadHttpFilter,
} from './player-read-http.filter';

interface FilterResponse {
  statusCode: number;
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  setHeader: jest.Mock;
  getHeader: jest.Mock;
  end: jest.Mock;
  destroy: jest.Mock;
  headers: Map<string, string>;
}

const makeResponse = (): FilterResponse => {
  const headers = new Map<string, string>();
  const response: FilterResponse = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    headers,
    setHeader: jest.fn((name: string, value: string) => {
      headers.set(name.toLowerCase(), value);
    }),
    getHeader: jest.fn((name: string) => headers.get(name.toLowerCase())),
    end: jest.fn(),
    destroy: jest.fn(),
  };
  return response;
};

const makeHost = (response: FilterResponse): ArgumentsHost => {
  const http = {
    getResponse: () => response,
    getRequest: () => ({}),
  };
  // SAFETY: the test host implements the only switchToHttp shape the filter consumes.
  return { switchToHttp: () => http } as ArgumentsHost;
};

const REASON_TABLE: readonly (readonly [PlayerReadErrorReason, number, string, string])[] = [
  ['not_found', 404, 'NOT_FOUND', 'Not Found'],
  ['forbidden', 403, 'FORBIDDEN', 'Player read forbidden'],
  ['session_expired', 401, 'UNAUTHORIZED', 'Authentication required'],
  ['target_unavailable', 409, 'PlayerTargetUnavailable', 'Player target unavailable'],
  ['target_changed', 409, 'PlayerTargetChanged', 'Player target changed'],
  ['enrollment_mismatch', 409, 'PlayerTargetChanged', 'Player target changed'],
  ['busy', 409, 'PlayerReadBusy', 'Player read busy'],
  ['capacity', 429, 'RATE_LIMITED', 'Too many requests'],
  ['unsupported', 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported'],
  ['enrollment_expired', 409, 'PlayerCapabilityUnsupported', 'Player read profile unsupported'],
  ['unavailable', 503, 'PlayerReadUnavailable', 'Player state unavailable'],
  ['malformed', 503, 'PlayerReadUnavailable', 'Player state unavailable'],
  ['enrollment_clock_untrusted', 503, 'PlayerReadUnavailable', 'Player state unavailable'],
  ['flag_off', 503, 'PlayerReadUnavailable', 'Player state unavailable'],
  ['timeout', 504, 'PlayerReadTimeout', 'Player read timed out'],
];

describe('PlayerReadHttpFilter mappings', () => {
  it('maps every PlayerReadError reason to the fixed table', () => {
    for (const [reason, statusCode, error, message] of REASON_TABLE) {
      expect(mapPlayerReadErrorReason(reason)).toEqual({
        statusCode,
        error,
        message,
      });
    }
  });

  it('normalizes auth and guard exceptions without leaking details', () => {
    expect(mapPlayerReadHttpException(new UnauthorizedException())).toEqual({
      statusCode: 401,
      error: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
    expect(mapPlayerReadHttpException(new ForbiddenException())).toEqual({
      statusCode: 403,
      error: 'FORBIDDEN',
      message: 'Player read forbidden',
    });
    for (const code of ['AccountPending', 'AccountBanned', 'PasswordChangeRequired']) {
      expect(mapPlayerReadHttpException(new ForbiddenException({ error: code }))).toEqual({
        statusCode: 403,
        error: code,
        message: 'Player read forbidden',
      });
    }
    expect(mapPlayerReadHttpException(new ForbiddenException({ error: 'Other' }))).toEqual({
      statusCode: 403,
      error: 'FORBIDDEN',
      message: 'Player read forbidden',
    });
    expect(mapPlayerReadHttpException(new BadRequestException('secret detail'))).toEqual({
      statusCode: 400,
      error: 'BAD_REQUEST',
      message: 'Invalid player read request',
    });
    expect(mapPlayerReadHttpException(new NotFoundException())).toEqual({
      statusCode: 404,
      error: 'NOT_FOUND',
      message: 'Not Found',
    });
    expect(mapPlayerReadHttpException(new Error('secret stack detail'))).toEqual({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    });
  });

  it('maps guard throttle errors to 429 with Retry-After unless already set', () => {
    expect(mapPlayerReadHttpException(new ThrottlerException())).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      retryAfter: '60',
    });
    expect(mapPlayerReadHttpException(new ThrottlerException(), '12')).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      retryAfter: '12',
    });
  });

  it('maps management budget exhaustion to 429 with genuine Retry-After', () => {
    expect(mapPlayerReadHttpException(new PlayerReadBudgetExceededError(37))).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
      retryAfter: '37',
    });
  });
});

describe('PlayerReadHttpFilter response writer', () => {
  let filter: PlayerReadHttpFilter;

  beforeEach(() => {
    filter = new PlayerReadHttpFilter();
  });

  it('writes fixed no-store JSON once for service errors', () => {
    const response = makeResponse();
    filter.catch(new PlayerReadError('target_changed'), makeHost(response));
    const body = JSON.stringify({
      statusCode: 409,
      error: 'PlayerTargetChanged',
      message: 'Player target changed',
    });
    expect(response.statusCode).toBe(409);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(body, 'utf8')));
    expect(response.end).toHaveBeenCalledTimes(1);
    expect(response.end).toHaveBeenCalledWith(body);
    expect(response.headers.get('retry-after')).toBeUndefined();
  });

  it('preserves an existing Retry-After header on 429 and sets none on capacity', () => {
    const throttled = makeResponse();
    throttled.headers.set('retry-after', '12');
    filter.catch(new ThrottlerException(), makeHost(throttled));
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers.get('retry-after')).toBe('12');
    expect(throttled.end).toHaveBeenCalledTimes(1);

    const budget = makeResponse();
    filter.catch(new PlayerReadBudgetExceededError(9), makeHost(budget));
    expect(budget.statusCode).toBe(429);
    expect(budget.headers.get('retry-after')).toBe('9');
    expect(budget.headers.get('cache-control')).toBe('no-store');
    expect(budget.end).toHaveBeenCalledTimes(1);

    const capacity = makeResponse();
    filter.catch(new PlayerReadError('capacity'), makeHost(capacity));
    expect(capacity.statusCode).toBe(429);
    expect(capacity.headers.get('retry-after')).toBeUndefined();
  });

  it('maps unexpected failures to static 503 with no raw message', () => {
    const response = makeResponse();
    filter.catch(new Error('raw-secret-player-name'), makeHost(response));
    expect(response.statusCode).toBe(503);
    const body = JSON.stringify({
      statusCode: 503,
      error: 'PlayerReadUnavailable',
      message: 'Player state unavailable',
    });
    expect(response.end).toHaveBeenCalledWith(body);
    expect(body).not.toContain('raw-secret-player-name');
  });

  it('never writes a second response after headers were sent', () => {
    for (const [mutate, expectDestroy] of [
      [
        (response: FilterResponse) => {
          response.headersSent = true;
        },
        true,
      ],
      [
        (response: FilterResponse) => {
          response.writableEnded = true;
        },
        false,
      ],
      [
        (response: FilterResponse) => {
          response.destroyed = true;
        },
        false,
      ],
    ] as const) {
      const response = makeResponse();
      mutate(response);
      filter.catch(new PlayerReadError('unavailable'), makeHost(response));
      expect(response.end).not.toHaveBeenCalled();
      expect(response.setHeader).not.toHaveBeenCalled();
      if (expectDestroy) expect(response.destroy).toHaveBeenCalledTimes(1);
      else expect(response.destroy).not.toHaveBeenCalled();
    }
  });
});
