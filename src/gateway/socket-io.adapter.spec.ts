import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { ServerOptions } from 'socket.io';
import { SocketIoAdapter } from './socket-io.adapter';
import { SocketReservationService } from './socket-reservation.service';

type FakeIoServer = {
  opts: Partial<ServerOptions>;
  engine: { on: jest.Mock };
  close: jest.Mock;
};
type RawHeaders = {
  origin?: string | readonly string[];
  cookie?: string | readonly string[];
};
const request = (headers: RawHeaders): Pick<IncomingMessage, 'headers'> => {
  return (
    /* SAFETY: Node IncomingMessage produces the headers member; this fixture preserves
    the exact origin and cookie fields consumed by allowRequest. */ {
      headers: {
        origin: headers.origin,
        cookie: headers.cookie,
      },
    } as Pick<IncomingMessage, 'headers'>
  );
};

describe('SocketIoAdapter', () => {
  let adapter: SocketIoAdapter;
  let createServerSpy: jest.SpyInstance;
  let fakeServer: FakeIoServer;

  beforeEach(() => {
    // SAFETY: NestJS ConfigService consumers read only get(); this double provides that
    // collaborator contract, while IoAdapter creates the Socket.IO server below.
    const config = {
      get: jest.fn().mockReturnValue('http://localhost:5173'),
    } satisfies Pick<ConfigService, 'get'>;
    adapter = new SocketIoAdapter(new SocketReservationService(), config, createServer());
    fakeServer = { opts: {}, engine: { on: jest.fn() }, close: jest.fn() };
    createServerSpy = jest.spyOn(IoAdapter.prototype, 'createIOServer').mockReturnValue(
      /* SAFETY: IoAdapter.createIOServer produces the Socket.IO surface; fakeServer provides
        opts, engine.on, and close, the exact members consumed below. */ fakeServer as never,
    );
  });

  afterEach(() => {
    createServerSpy.mockRestore();
  });

  it('forces the hardened Socket.IO options', () => {
    adapter.createIOServer(0);
    const rawOptions = createServerSpy.mock.calls[0]?.[1];
    // SAFETY: Socket.IO framework producer createIOServer supplies ServerOptions; its contract
    // invariant exposes cors, maxHttpBufferSize, perMessageDeflate, connectTimeout, and recovery.
    const options = rawOptions as ServerOptions;

    expect(options.cors).toEqual({ origin: 'http://localhost:5173', credentials: true });
    expect(options.maxHttpBufferSize).toBe(16 * 1024);
    expect(options.perMessageDeflate).toBe(false);
    expect(options.connectTimeout).toBe(5000);
    expect(options.connectionStateRecovery).toBe(false);
    expect(fakeServer.engine.on).toHaveBeenCalledWith('connection', expect.any(Function));
  });

  it.each([
    ['exact origin', { origin: 'http://localhost:5173' }, true],
    ['canonical default port', { origin: 'http://localhost:5173/' }, true],
    ['foreign origin', { origin: 'http://evil.test' }, false],
    ['null origin', { origin: 'null' }, false],
    ['malformed origin', { origin: 'not an origin' }, false],
    ['whitespace origin', { origin: ' http://localhost:5173' }, false],
    ['array origin', { origin: ['http://localhost:5173'] }, false],
  ] as const)('handles %s', (_label, headers, allowed) => {
    const callback = jest.fn();
    adapter.allowRequest(request(headers), callback);

    expect(callback).toHaveBeenCalledWith(null, allowed);
  });

  it.each([
    ['no origin and no cookie', {}, true],
    ['empty cookie header', { cookie: '' }, false],
    ['duplicate cookie header', { cookie: ['a=1', 'b=2'] }, false],
    ['unrelated cookie header', { cookie: 'csrf=abc' }, false],
  ] as const)('handles %s', (_label, headers, allowed) => {
    const callback = jest.fn();
    adapter.allowRequest(request(headers), callback);

    expect(callback).toHaveBeenCalledWith(null, allowed);
  });

  it('merges caller options before forcing security options', () => {
    // SAFETY: Socket.IO callers produce ServerOptions; this fixture supplies cors,
    // maxHttpBufferSize, perMessageDeflate, and connectTimeout for the adapter override.
    const callerOptions = {
      cors: { origin: 'http://evil.test', credentials: false },
      maxHttpBufferSize: 1,
      perMessageDeflate: true,
      connectTimeout: 1,
    };
    // SAFETY: Socket.IO caller configuration is the producer; the ServerOptions contract
    // invariant supplies cors, maxHttpBufferSize, perMessageDeflate, and connectTimeout.
    const typedCallerOptions = callerOptions as ServerOptions;
    adapter.createIOServer(0, typedCallerOptions);
    const rawOptions = createServerSpy.mock.calls[0]?.[1];
    // SAFETY: Socket.IO framework producer createIOServer supplies ServerOptions; its contract
    // invariant exposes cors, maxHttpBufferSize, perMessageDeflate, and connectTimeout.
    const options = rawOptions as ServerOptions;

    expect(options.cors).toEqual({ origin: 'http://localhost:5173', credentials: true });
    expect(options.maxHttpBufferSize).toBe(16 * 1024);
    expect(options.perMessageDeflate).toBe(false);
    expect(options.connectTimeout).toBe(5000);
  });

  it('closes clients, force-closes HTTP connections, then closes the Socket.IO server', async () => {
    const order: string[] = [];
    let finishClose: (() => void) | undefined;
    const fake = {
      engine: {
        close: jest.fn(() => {
          order.push('engine:close');
        }),
      },
      httpServer: {
        closeAllConnections: jest.fn(() => {
          order.push('http:closeAllConnections');
        }),
      },
      close: jest.fn((callback?: (error?: Error) => void) => {
        order.push('server:close');
        finishClose = () => {
          order.push('server:close:callback');
          callback?.();
        };
        return Promise.resolve();
      }),
    };
    // SAFETY: Socket.IO Server.close producer consumes engine, httpServer and the
    // close callback; this fixture supplies exactly those members under test.
    const closing = adapter.close(fake as never);
    expect(order).toEqual(['engine:close', 'http:closeAllConnections', 'server:close']);
    expect(finishClose).toBeDefined();
    finishClose?.();
    await expect(closing).resolves.toBeUndefined();
    expect(order).toEqual([
      'engine:close',
      'http:closeAllConnections',
      'server:close',
      'server:close:callback',
    ]);
  });

  it('falls back to the constructor HTTP server when the Socket.IO server has none', async () => {
    const httpServer = createServer();
    const closeAllSpy = jest.spyOn(httpServer, 'closeAllConnections').mockImplementation(() => {});
    const config = {
      get: jest.fn().mockReturnValue('http://localhost:5173'),
    } satisfies Pick<ConfigService, 'get'>;
    const withHttpServer = new SocketIoAdapter(new SocketReservationService(), config, httpServer);
    const fake = {
      engine: { close: jest.fn() },
      httpServer: undefined,
      close: jest.fn((callback?: (error?: Error) => void) => {
        callback?.();
        return Promise.resolve();
      }),
    };
    // SAFETY: Socket.IO Server.close producer consumes the real httpServer from the
    // adapter constructor and the fixtures' engine/close members.
    await expect(withHttpServer.close(fake as never)).resolves.toBeUndefined();
    expect(closeAllSpy).toHaveBeenCalledTimes(1);
    closeAllSpy.mockRestore();
  });

  it('skips Socket.IO namespace instances closed by the root server', async () => {
    const namespace = {
      engine: undefined,
      httpServer: { closeAllConnections: jest.fn() },
      close: undefined,
    };
    // SAFETY: Nest's websockets container stores root Server and Namespace
    // instances; namespaces expose neither engine nor close.
    await expect(adapter.close(namespace as never)).resolves.toBeUndefined();
    expect(namespace.httpServer.closeAllConnections).not.toHaveBeenCalled();
  });

  it('still closes Socket.IO when the HTTP server lacks force-close support', async () => {
    const config = {
      get: jest.fn().mockReturnValue('http://localhost:5173'),
    } satisfies Pick<ConfigService, 'get'>;
    const adapterWithBareServer = new SocketIoAdapter(
      new SocketReservationService(),
      config,
      createServer(),
    );
    const fake = {
      engine: { close: jest.fn() },
      httpServer: {},
      close: jest.fn((callback?: (error?: Error) => void) => {
        callback?.();
        return Promise.resolve();
      }),
    };
    // SAFETY: Socket.IO Server.close producer consumes engine, httpServer and the
    // close callback; this fixture verifies the optional force-close path.
    await expect(adapterWithBareServer.close(fake as never)).resolves.toBeUndefined();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });
});
