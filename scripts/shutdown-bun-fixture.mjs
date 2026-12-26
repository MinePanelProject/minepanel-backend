// Bun 1.3.14 shutdown fixture: real HTTP server + Socket.IO adapter + connected
// socket.io-client/keep-alive client, driven through the production
// ShutdownCoordinator and a real SIGTERM handler. The clean path sets
// process.exitCode and lets the runtime exit naturally (no process.exit).
import http from 'node:http';
import net from 'node:net';
import { io as ioClient } from 'socket.io-client';
import { SocketIoAdapter } from '../src/gateway/socket-io.adapter.ts';
import { SocketReservationService } from '../src/gateway/socket-reservation.service.ts';
import { ShutdownCoordinator } from '../src/servers/shutdown-coordinator.ts';

const mode = process.argv[2] ?? 'zero';
const origin = 'http://127.0.0.1:1';

const server = http.createServer((_request, response) => response.end('ok'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (address === null || typeof address === 'string') {
  throw new Error('fixture failed to bind a loopback TCP port');
}
const port = address.port;
const adapter = new SocketIoAdapter(new SocketReservationService(), { get: () => origin }, server);
const io = adapter.createIOServer(0);

if (mode === 'websocket' || mode === 'both') {
  const websocketClient = ioClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    extraHeaders: { origin },
    reconnection: false,
    forceNew: true,
  });
  await new Promise((resolve, reject) => {
    websocketClient.once('connect', resolve);
    websocketClient.once('connect_error', reject);
  });
}

if (mode === 'keepalive' || mode === 'both') {
  const keepaliveSocket = net.connect(port, '127.0.0.1', () => {
    keepaliveSocket.write(
      'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n',
    );
  });
  await new Promise((resolve, reject) => {
    keepaliveSocket.once('data', resolve);
    keepaliveSocket.once('error', reject);
  });
}

const admission = {
  beginShutdown() {},
  async drainUntil() {
    return true;
  },
};
const ownership = {
  async teardown(drain) {
    await drain?.();
    return { drained: true };
  },
};
const coordinator = new ShutdownCoordinator({
  admission,
  ownership,
  closeApp: () => adapter.close(io),
  logger: console,
});

let shutdownStarted = false;
process.once('SIGTERM', () => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  void coordinator.shutdown('signal').then(
    (outcome) => {
      process.exitCode = outcome.exitCode;
      console.log(`SHUTDOWN_OUTCOME ${JSON.stringify(outcome)}`);
    },
    (error) => {
      console.error('SHUTDOWN_ERROR', error);
      process.exitCode = 1;
    },
  );
});

console.log(`READY ${mode} ${port}`);
