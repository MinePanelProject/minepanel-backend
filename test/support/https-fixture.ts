import type { AddressInfo } from 'node:net';
import net from 'node:net';
import tls from 'node:tls';
import { z } from 'zod';
import { makeSelfSignedCert } from './smtp-fixture';

export type HttpsFixtureMode =
  | 'accept'
  | 'status'
  | 'redirect'
  | 'drop_after_request'
  | 'silent'
  | 'oversize_headers';

export interface HttpsFixtureOptions {
  mode?: HttpsFixtureMode;
  status?: number;
  certNames?: string[];
}

export interface HttpsTranscript {
  connections: number;
  requests: number;
  methods: string[];
  paths: string[];
  headers: Array<Record<string, string>>;
  bodies: string[];
  sni: string | null;
  tlsVersion: string | null;
}

export interface HttpsFixture {
  port: number;
  certPem: string;
  transcript(): HttpsTranscript;
  reset(): void;
  close(): Promise<void>;
}

const freshTranscript = (): HttpsTranscript => ({
  connections: 0,
  requests: 0,
  methods: [],
  paths: [],
  headers: [],
  bodies: [],
  sni: null,
  tlsVersion: null,
});

const STRING_OR_NULL = z.string().nullable();
const STRING = z.string();

export const startHttpsFixture = async (
  options: HttpsFixtureOptions = {},
): Promise<HttpsFixture> => {
  const mode = options.mode ?? 'accept';
  const { keyPem, certPem } = makeSelfSignedCert(options.certNames ?? ['hooks.test.invalid']);
  let transcript = freshTranscript();
  const sockets = new Set<net.Socket>();

  const handler = (socket: tls.TLSSocket): void => {
    transcript.connections += 1;
    const sni = STRING_OR_NULL.safeParse(socket.servername);
    if (sni.success && sni.data !== null) transcript.sni = sni.data;
    const protocol = STRING.safeParse(socket.getProtocol?.());
    if (protocol.success) transcript.tlsVersion = protocol.data;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);

    let buffer = Buffer.alloc(0);
    let handled = false;
    const respond = (statusLine: string, extraHeaders: string[] = []): void => {
      if (socket.destroyed) return;
      socket.end(
        Buffer.from(
          [`HTTP/1.1 ${statusLine}`, ...extraHeaders, 'Connection: close', '', ''].join('\r\n'),
          'utf8',
        ),
      );
    };
    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (buffer.length > 16_384) socket.destroy();
        return;
      }
      const lines = buffer.subarray(0, headerEnd).toString('utf8').split('\r\n');
      const requestLine = lines[0] ?? '';
      const match = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+) HTTP\/1\.[01]$/u.exec(
        requestLine,
      );
      if (match?.[1] === undefined || match[2] === undefined) {
        socket.destroy();
        return;
      }
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        const name = line.slice(0, separator).trim().toLowerCase();
        headers[name] = line.slice(separator + 1).trim();
      }
      const contentLength = Number(headers['content-length'] ?? '0');
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + contentLength) return;
      handled = true;
      const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
      transcript.requests += 1;
      transcript.methods.push(match[1]);
      transcript.paths.push(match[2]);
      transcript.headers.push(headers);
      transcript.bodies.push(body);
      if (mode === 'drop_after_request') {
        socket.destroy();
        return;
      }
      if (mode === 'silent') return;
      if (mode === 'redirect') {
        respond('302 Found', [
          'Location: https://hooks.test.invalid/elsewhere',
          'Content-Length: 0',
        ]);
        return;
      }
      if (mode === 'oversize_headers') {
        respond('200 OK', [`X-Oversize: ${'a'.repeat(9_000)}`, 'Content-Length: 0']);
        return;
      }
      if (mode === 'status') {
        const code = options.status ?? 500;
        respond(`${code} Fixture`, ['Content-Length: 0']);
        return;
      }
      respond('204 No Content');
    });
  };

  const server = tls.createServer({ key: keyPem, cert: certPem, minVersion: 'TLSv1.2' }, handler);
  server.on('tlsClientError', () => undefined);
  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  // SAFETY: the fixture server just bound a TCP port on 127.0.0.1, so address() is AddressInfo.
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    certPem,
    transcript: () => transcript,
    reset: () => {
      transcript = freshTranscript();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
