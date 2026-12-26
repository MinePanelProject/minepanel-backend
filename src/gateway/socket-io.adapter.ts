import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { ServerOptions, Server as SocketIoServer } from 'socket.io';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import { type ReservedEngineSocket, SocketReservationService } from './socket-reservation.service';

type CloseableHttpServer = {
  closeAllConnections?: () => void;
};

type CloseableSocketIoServer = {
  engine?: { close?: () => void };
  httpServer?: CloseableHttpServer;
  close?: (callback?: (error?: Error) => void) => void;
};

const isStringOrigin = (value: string | string[] | undefined): value is string =>
  typeof value === 'string';
@Injectable()
export class SocketIoAdapter extends IoAdapter {
  private readonly canonicalOrigin: string;

  constructor(
    private readonly reservationService: SocketReservationService,
    configService: Pick<ConfigService, 'get'>,
    httpServer: HttpServer,
  ) {
    super(httpServer);
    this.canonicalOrigin = getCanonicalCorsOrigin(configService);
  }

  createIOServer(port: number, options?: ServerOptions): SocketIoServer {
    // SAFETY: Nest's IoAdapter producer returns the Socket.IO server contract; its
    // Engine.IO connection event produces raw connections whose id is consumed by admission.
    const server = super.createIOServer(port, {
      ...options,
      cors: { origin: this.canonicalOrigin, credentials: true },
      allowRequest: (req, callback) => this.allowRequest(req, callback),
      maxHttpBufferSize: 16 * 1024,
      perMessageDeflate: false,
      connectTimeout: 5000,
      connectionStateRecovery: false,
    }) as SocketIoServer;

    server.engine.on('connection', (rawConn: ReservedEngineSocket) => {
      this.reservationService.reserve(rawConn);
    });

    return server;
  }

  override async close(server: SocketIoServer): Promise<void> {
    // Nest's SocketModule passes both the root Socket.IO server and namespaces
    // from its sockets container. Namespaces have no engine/close and are closed
    // by the root server, so only the root instance performs transport close.
    // SAFETY: Socket.IO Server and Namespace are the only instances stored by
    // Nest's websockets container; this shape guards the root-only members.
    const target = server as CloseableSocketIoServer;
    if (target.engine?.close === undefined || target.close === undefined) {
      return;
    }
    // Close Socket.IO clients first, then force-close the HTTP server's
    // connections before asking Socket.IO to close. Bun 1.3.14 never invokes
    // httpServer.close(cb) once an upgraded WebSocket connection existed, even
    // after the engine closed it, so Socket.IO Server.close() hangs app.close().
    // closeAllConnections() must run before httpServer.close(); calling it
    // while close() is pending does not release Bun's callback.
    target.engine.close();
    // SAFETY: Socket.IO's TServerInstance is Node's http/https/http2 server; the
    // Bun node:http server and Node's http(s) servers expose closeAllConnections,
    // guarded by the optional check below before calling.
    const httpServer = (target.httpServer ?? this.httpServer) as CloseableHttpServer | undefined;
    httpServer?.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      target.close?.(() => resolve());
    });
  }

  allowRequest(
    req: Pick<IncomingMessage, 'headers'>,
    callback: (err: Error | null, allow: boolean) => void,
  ): void {
    const origin = req.headers.origin;
    const cookie = req.headers.cookie;

    if (origin === undefined && cookie === undefined) {
      callback(null, true);
      return;
    }

    if (!isStringOrigin(origin)) {
      callback(null, false);
      return;
    }

    if (origin !== origin.trim() || origin.length === 0) {
      callback(null, false);
      return;
    }

    let normalized: string;

    try {
      normalized = new URL(origin).origin;
    } catch {
      callback(null, false);
      return;
    }

    if (normalized !== this.canonicalOrigin) {
      callback(null, false);
      return;
    }

    callback(null, true);
  }
}
