import { ConfigService } from '@nestjs/config';
import {
  ConnectedSocket,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { DefaultEventsMap, Namespace, Socket } from 'socket.io';
import { parseConsoleFlag } from 'src/console/console-config';
import { SocketReservationService } from 'src/gateway/socket-reservation.service';
import { CONSOLE_STREAM_EVENTS, CONSOLE_STREAM_POLLING_MESSAGE } from './realtime.constants';
import { ConsoleStreamService, type ConsoleStreamSocket } from './stream-gateway.service';
import type { ConsoleStreamTicketPayload } from './stream-ticket.store';
import { ConsoleStreamTicketStore } from './stream-ticket.store';

type StreamSocketData = { streamTicket?: ConsoleStreamTicketPayload };
type StreamSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, StreamSocketData>;
type StreamNamespace = Namespace<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  StreamSocketData
>;
type StreamAuthCandidate = { ticket?: unknown };
type ParsedOriginHeader =
  | Readonly<{ ok: true; origin: string | undefined }>
  | Readonly<{ ok: false }>;

const isPlainRecord = (value: unknown): value is object => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const parseRawOriginHeader = (value: unknown): ParsedOriginHeader => {
  if (Array.isArray(value)) return { ok: false };
  if (typeof value === 'string') return { ok: true, origin: value };
  if (value === undefined) return { ok: true, origin: undefined };
  return { ok: false };
};

const parseAuthTicket = (value: unknown): string | null => {
  if (!isPlainRecord(value)) return null;
  const authKeys = Object.keys(value);
  if (authKeys.length !== 1 || authKeys[0] !== 'ticket') return null;
  // SAFETY: isPlainRecord established a plain object; the sole own key is ticket and its value is narrowed here.
  const candidate = value as StreamAuthCandidate;
  return isNonEmptyString(candidate.ticket) ? candidate.ticket : null;
};

@WebSocketGateway({ namespace: '/console-stream' })
export class ConsoleStreamGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  constructor(
    private readonly configService: ConfigService,
    private readonly reservationService: SocketReservationService,
    private readonly store: ConsoleStreamTicketStore,
    private readonly streamService: ConsoleStreamService,
  ) {}

  afterInit(namespace: StreamNamespace): void {
    namespace.use((socket, next) => {
      try {
        this.handleNamespaceHandshake(socket, next);
      } catch {
        this.reject(socket, next);
      }
    });
  }

  handleConnection(@ConnectedSocket() socket: StreamSocket): void {
    const engineId = this.engineId(socket);
    if (engineId !== null) this.reservationService.release(engineId, false);
    const ticket = socket.data.streamTicket;
    if (ticket === undefined || !socket.connected) {
      this.disconnectRaw(socket);
      return;
    }
    // SAFETY: Socket.IO's namespace Socket exposes the exact emit/disconnect/on/conn
    // contract consumed by ConsoleStreamService; the interface is a narrow structural view.
    const streamSocket = socket as ConsoleStreamSocket;
    this.streamService.start(streamSocket, ticket);
  }

  handleDisconnect(@ConnectedSocket() socket: StreamSocket): void {
    this.streamService.disconnect(socket.id);
  }

  private handleNamespaceHandshake(socket: StreamSocket, next: (err?: Error) => void): void {
    const flag = parseConsoleFlag(this.configService.get<string>('SERVER_CONSOLE_STREAM_ENABLED'));
    if (!flag.enabled) {
      this.reject(socket, next);
      return;
    }

    const transportName = socket.conn?.transport?.name;
    if (transportName !== 'websocket') {
      this.reject(socket, next);
      return;
    }

    const query = socket.handshake.query;
    if (
      Object.hasOwn(query, 'ticket') ||
      Object.hasOwn(query, 'token') ||
      Object.hasOwn(query, 'access_token')
    ) {
      this.reject(socket, next);
      return;
    }

    const parsedOrigin = parseRawOriginHeader(socket.handshake.headers.origin);
    if (!parsedOrigin.ok) {
      this.reject(socket, next);
      return;
    }
    const rawOrigin = parsedOrigin.origin;
    const cookieHeader = socket.handshake.headers.cookie;
    if (rawOrigin === undefined && cookieHeader !== undefined) {
      this.reject(socket, next);
      return;
    }

    const ticketValue = parseAuthTicket(socket.handshake.auth);
    if (ticketValue === null) {
      this.reject(socket, next);
      return;
    }

    // Synchronous atomic lookup + delete before any DB check; wrong Origin or
    // expired timing still consumes the ticket (fail closed).
    const ticket = this.store.consume(ticketValue, rawOrigin);
    if (ticket === null) {
      this.reject(socket, next);
      return;
    }

    const engineId = this.engineId(socket);
    if (engineId === null || !this.reservationService.claim(engineId, 'console-stream')) {
      this.reject(socket, next);
      return;
    }

    socket.data.streamTicket = ticket;
    next();
  }

  private engineId(socket: StreamSocket): string | null {
    const rawConn: unknown = socket.conn;
    // SAFETY: Engine.IO Socket exposes its connection id at runtime; Socket.IO's type keeps it private.
    const candidate = (rawConn as { id?: unknown } | undefined)?.id;
    return isNonEmptyString(candidate) ? candidate : null;
  }

  private reject(socket: StreamSocket, next: (err?: Error) => void): void {
    const engineId = this.engineId(socket);
    if (engineId !== null) this.reservationService.release(engineId, true);
    this.disconnectRaw(socket);
    next(new Error(CONSOLE_STREAM_POLLING_MESSAGE));
  }

  private disconnectRaw(socket: StreamSocket): void {
    try {
      socket.conn.close();
    } catch {
      // raw transport may already be closed
    }
  }
}

export { CONSOLE_STREAM_EVENTS };
