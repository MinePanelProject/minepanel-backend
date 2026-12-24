/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { EventEmitter } from 'node:events';
import { BadRequestException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PlayerReadController } from './player-read.controller';
import {
  type PlayerReadCaller,
  type PlayerReadExecutionOptions,
  type PlayerReadService,
} from './player-read.service';
import {
  PLAYER_READ_MAX_ENVELOPE_BYTES,
  PlayerReadError,
  type PlayerReadOperation,
  type PlayerReadPreparedResponse,
} from './player-read.types';
import { PlayerReadBudget, PlayerReadBudgetExceededError } from './player-read-budget';

const VALID_ID = '22222222-2222-4222-8222-222222222222';
const PREPARED_ROSTER_BODY =
  '{"count":1,"maxPlayers":20,"players":[{"name":"Alice"}],"observedAt":"2026-01-01T00:00:00.000Z"}';
const PREPARED_WHITELIST_BODY = '{"players":[],"observedAt":"2026-01-01T00:00:00.000Z"}';
const PREPARED_ROSTER: PlayerReadPreparedResponse = {
  kind: 'roster.list',
  body: PREPARED_ROSTER_BODY,
  byteLength: Buffer.byteLength(PREPARED_ROSTER_BODY, 'utf8'),
};
const PREPARED_WHITELIST: PlayerReadPreparedResponse = {
  kind: 'whitelist.list',
  body: PREPARED_WHITELIST_BODY,
  byteLength: Buffer.byteLength(PREPARED_WHITELIST_BODY, 'utf8'),
};

interface MockResponse
  extends Omit<
    Response,
    | 'statusCode'
    | 'writableEnded'
    | 'headersSent'
    | 'destroyed'
    | 'setHeader'
    | 'getHeader'
    | 'removeHeader'
    | 'end'
  > {
  statusCode: number;
  writableEnded: boolean;
  headersSent: boolean;
  destroyed: boolean;
  headers: Map<string, string>;
  bodies: Buffer[];
  setHeader: jest.Mock;
  getHeader: jest.Mock;
  removeHeader: jest.Mock;
  end: jest.Mock;
}

const makeRequest = (overrides?: {
  user?: { id: string; username: string; role: string } | undefined;
  accessTokenExpiresAtMs?: number;
  aborted?: boolean;
  ip?: string;
}): Request => {
  const req = new EventEmitter() as Request;
  req.user =
    'user' in (overrides ?? {})
      ? overrides?.user
      : { id: '11111111-1111-4111-8111-111111111111', username: 'admin', role: 'ADMIN' };
  req.accessTokenExpiresAtMs = overrides?.accessTokenExpiresAtMs ?? 4_102_444_800_000;
  req.aborted = overrides?.aborted ?? false;
  Object.defineProperty(req, 'ip', {
    value: overrides?.ip ?? '203.0.113.10',
    configurable: true,
  });
  return req;
};

const makeResponse = (): MockResponse => {
  const res = new EventEmitter() as unknown as MockResponse;
  res.headers = new Map<string, string>();
  res.bodies = [];
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setHeader = jest.fn((name: string, value: string) => {
    res.headers.set(name.toLowerCase(), value);
    return res;
  });
  res.getHeader = jest.fn((name: string) => res.headers.get(name.toLowerCase()));
  res.removeHeader = jest.fn((name: string) => {
    res.headers.delete(name.toLowerCase());
  });
  res.end = jest.fn((body?: Buffer | string) => {
    if (body !== undefined) res.bodies.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
    res.writableEnded = true;
    res.headersSent = true;
    return res;
  });
  return res;
};

const makeController = (
  onExecute: (
    principal: PlayerReadCaller,
    serverId: string,
    operation: PlayerReadOperation,
    options: PlayerReadExecutionOptions,
  ) => Promise<void>,
  budget: PlayerReadBudget = new PlayerReadBudget({ monotonicNow: () => 0 }),
): { controller: PlayerReadController; execute: jest.Mock; budget: PlayerReadBudget } => {
  const execute = jest.fn(onExecute);
  // SAFETY: the test service implements only executePlayerRead, the sole method consumed by the controller.
  const service = { executePlayerRead: execute } as unknown as PlayerReadService;
  return {
    controller: new PlayerReadController(service, budget),
    execute,
    budget,
  };
};

describe('PlayerReadController', () => {
  it('passes trusted principal/id/constant operation/signal and writes prepared roster bytes once', async () => {
    const { controller, execute } = makeController(async (_principal, _id, _op, options) => {
      options.release(PREPARED_ROSTER);
    });
    const req = makeRequest({ accessTokenExpiresAtMs: 4_102_444_800_000 });
    const res = makeResponse();
    await controller.online(VALID_ID, req, res);
    expect(execute).toHaveBeenCalledTimes(1);
    const args = execute.mock.calls[0] as unknown[];
    expect(args[0]).toEqual({
      userId: '11111111-1111-4111-8111-111111111111',
      accessExpiresAtEpochMs: 4_102_444_800_000,
    });
    expect(args[1]).toBe(VALID_ID);
    expect(args[2]).toEqual({ kind: 'roster.list' });
    if (args[3] === null || typeof args[3] !== 'object') throw new Error('missing options');
    const options = args[3] as PlayerReadExecutionOptions;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal?.aborted).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-length')).toBe(String(PREPARED_ROSTER.byteLength));
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('etag')).toBeUndefined();
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.bodies).toHaveLength(1);
    expect(res.bodies[0]?.toString('utf8')).toBe(PREPARED_ROSTER.body);
    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('maps the whitelist route to the constant whitelist.list operation', async () => {
    const { controller, execute } = makeController(async (_principal, _id, _op, options) => {
      options.release(PREPARED_WHITELIST);
    });
    const res = makeResponse();
    await controller.whitelist(VALID_ID, makeRequest(), res);
    expect(execute.mock.calls[0]?.[2]).toEqual({ kind: 'whitelist.list' });
    expect(res.bodies[0]?.toString('utf8')).toBe(PREPARED_WHITELIST.body);
  });

  it('charges the shared budget across both handlers after id/user checks and before service', async () => {
    let now = 0;
    const budget = new PlayerReadBudget({ monotonicNow: () => now });
    const chargeSpy = jest.spyOn(budget, 'charge');
    const { controller, execute } = makeController(async (_principal, _id, operation, options) => {
      options.release(operation.kind === 'roster.list' ? PREPARED_ROSTER : PREPARED_WHITELIST);
    }, budget);
    await expect(
      controller.online('not-a-uuid', makeRequest(), makeResponse()),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.whitelist(VALID_ID, makeRequest({ user: undefined }), makeResponse()),
    ).rejects.toBeInstanceOf(PlayerReadError);
    expect(chargeSpy).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await controller.online(VALID_ID, makeRequest({ ip: '203.0.113.5' }), makeResponse());
      await controller.whitelist(VALID_ID, makeRequest({ ip: '203.0.113.5' }), makeResponse());
    }
    expect(chargeSpy).toHaveBeenCalledTimes(6);
    expect(chargeSpy).toHaveBeenNthCalledWith(
      1,
      '11111111-1111-4111-8111-111111111111',
      '203.0.113.5',
    );
    expect(execute).toHaveBeenCalledTimes(6);

    await expect(
      controller.online(VALID_ID, makeRequest({ ip: '203.0.113.5' }), makeResponse()),
    ).rejects.toBeInstanceOf(PlayerReadBudgetExceededError);
    await expect(
      controller.whitelist(VALID_ID, makeRequest({ ip: '203.0.113.5' }), makeResponse()),
    ).rejects.toMatchObject({ retryAfterSeconds: 60 });
    expect(execute).toHaveBeenCalledTimes(6);

    now = 60_000;
    await controller.whitelist(VALID_ID, makeRequest({ ip: '203.0.113.5' }), makeResponse());
    expect(execute).toHaveBeenCalledTimes(7);
  });

  it('keys budget by trusted principal id and req.ip, not by target uuid', async () => {
    const budget = new PlayerReadBudget({ monotonicNow: () => 0 });
    const chargeSpy = jest.spyOn(budget, 'charge');
    const { controller } = makeController(async (_principal, _id, operation, options) => {
      options.release(operation.kind === 'roster.list' ? PREPARED_ROSTER : PREPARED_WHITELIST);
    }, budget);
    const otherId = '33333333-3333-4333-8333-333333333333';
    await controller.online(VALID_ID, makeRequest({ ip: '198.51.100.7' }), makeResponse());
    await controller.whitelist(otherId, makeRequest({ ip: '198.51.100.7' }), makeResponse());
    expect(chargeSpy).toHaveBeenNthCalledWith(
      1,
      '11111111-1111-4111-8111-111111111111',
      '198.51.100.7',
    );
    expect(chargeSpy).toHaveBeenNthCalledWith(
      2,
      '11111111-1111-4111-8111-111111111111',
      '198.51.100.7',
    );
    const args = chargeSpy.mock.calls.flat();
    expect(args).not.toContain(VALID_ID);
    expect(args).not.toContain(otherId);
  });

  it('does not write a response or release after a client disconnect', async () => {
    let finishService: (() => void) | undefined;
    let releaseError: unknown;
    const { controller } = makeController(async (_principal, _id, _operation, options) => {
      await new Promise<void>((resolve) => {
        finishService = resolve;
      });
      try {
        options.release(PREPARED_ROSTER);
      } catch (error) {
        releaseError = error;
      }
    });
    const req = makeRequest();
    const res = makeResponse();
    const pending = controller.online(VALID_ID, req, res);
    await Promise.resolve();
    req.emit('aborted');
    finishService?.();
    await pending;
    expect(releaseError).toBeInstanceOf(Error);
    expect(res.end).not.toHaveBeenCalled();
    expect(res.bodies).toEqual([]);
  });

  it('rejects invalid id and missing user before service work', async () => {
    const { controller, execute } = makeController(async () => undefined);
    await expect(
      controller.online('not-a-uuid', makeRequest(), makeResponse()),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.online(VALID_ID, makeRequest({ user: undefined }), makeResponse()),
    ).rejects.toMatchObject({ reason: 'session_expired' });
    await expect(
      controller.online(VALID_ID, makeRequest({ user: undefined }), makeResponse()),
    ).rejects.toBeInstanceOf(PlayerReadError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects wrong-kind, size-mismatched, oversized or duplicate release writes', async () => {
    for (const prepared of [
      PREPARED_WHITELIST,
      { ...PREPARED_ROSTER, byteLength: PREPARED_ROSTER.byteLength + 1 },
      {
        ...PREPARED_ROSTER,
        body: 'x'.repeat(PLAYER_READ_MAX_ENVELOPE_BYTES + 1),
        byteLength: PLAYER_READ_MAX_ENVELOPE_BYTES + 1,
      },
    ]) {
      const { controller } = makeController(async (_principal, _id, _op, options) => {
        options.release(prepared);
      });
      const res = makeResponse();
      await expect(controller.online(VALID_ID, makeRequest(), res)).rejects.toThrow(
        'invalid prepared player read response',
      );
      expect(res.end).not.toHaveBeenCalled();
    }

    const { controller } = makeController(async (_principal, _id, _op, options) => {
      options.release(PREPARED_ROSTER);
      options.release(PREPARED_ROSTER);
    });
    const res = makeResponse();
    await expect(controller.online(VALID_ID, makeRequest(), res)).rejects.toThrow(
      'duplicate player read release',
    );
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('refuses to write after the response is closed or destroyed', async () => {
    const closed = makeController(async (_principal, _id, _op, options) => {
      options.release(PREPARED_ROSTER);
    });
    const closedRes = makeResponse();
    closedRes.destroyed = true;
    await expect(closed.controller.online(VALID_ID, makeRequest(), closedRes)).rejects.toThrow(
      'player read response unavailable',
    );
    expect(closedRes.end).not.toHaveBeenCalled();

    const ended = makeController(async (_principal, _id, _op, options) => {
      options.release(PREPARED_ROSTER);
    });
    const endedRes = makeResponse();
    endedRes.writableEnded = true;
    await expect(ended.controller.online(VALID_ID, makeRequest(), endedRes)).rejects.toThrow(
      'player read response unavailable',
    );
    expect(endedRes.end).not.toHaveBeenCalled();
  });

  it('links the abort signal to request abort and response close and detaches listeners', async () => {
    for (const trigger of ['aborted', 'close'] as const) {
      let capturedSignal: AbortSignal | undefined;
      let resolveService: (() => void) | undefined;
      const { controller } = makeController(async (_principal, _id, _op, options) => {
        capturedSignal = options.signal;
        await new Promise<void>((resolve) => {
          resolveService = resolve;
        });
      });
      const req = makeRequest();
      const res = makeResponse();
      const pending = controller.online(VALID_ID, req, res);
      await Promise.resolve();
      expect(capturedSignal?.aborted).toBe(false);
      if (trigger === 'aborted') req.emit('aborted');
      else res.emit('close');
      expect(capturedSignal?.aborted).toBe(true);
      resolveService?.();
      await pending;
      expect(req.listenerCount('aborted')).toBe(0);
      expect(res.listenerCount('close')).toBe(0);
    }
  });

  it('does not abort the signal on normal response close after release', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { controller } = makeController(async (_principal, _id, _op, options) => {
      capturedSignal = options.signal;
      options.release(PREPARED_ROSTER);
      res.emit('close');
    });
    const req = makeRequest();
    const res = makeResponse();
    await controller.online(VALID_ID, req, res);
    expect(capturedSignal?.aborted).toBe(false);
  });
});
