/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening */
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import tls from 'node:tls';
import { makeSelfSignedCert } from './smtp-fixture';

export const PROVIDER_FIXTURE_CERT_NAMES = [
  'login.microsoftonline.com',
  'user.auth.xboxlive.com',
  'xsts.auth.xboxlive.com',
  'api.minecraftservices.com',
];

export interface ProviderFixtureRequest {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly sni: string | null;
  readonly tlsVersion: string | null;
}

export interface ProviderFixtureResponse {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
  readonly silent?: boolean;
  readonly destroy?: boolean;
  readonly hold?: Promise<void>;
}

export type ProviderFixtureHandler = (
  request: ProviderFixtureRequest,
) => ProviderFixtureResponse | null | Promise<ProviderFixtureResponse | null>;

export interface ProviderFixtureProfile {
  readonly id: string;
  readonly name: string;
}

export interface MinecraftProviderFixture {
  readonly port: number;
  readonly certPem: string;
  requests(): ProviderFixtureRequest[];
  reset(): void;
  setHandler(handler: ProviderFixtureHandler | null): void;
  setProfile(profile: ProviderFixtureProfile): void;
  tokens(): Record<string, string>;
  close(): Promise<void>;
}

const DEFAULT_PROFILE: ProviderFixtureProfile = {
  id: '0123456789abcdef0123456789abcdef',
  name: 'Steve',
};

const DEFAULT_TOKENS = {
  msAccessToken: 'ms-access-token-sentinel',
  refreshToken: 'ms-refresh-token-sentinel-unsolicited',
  xboxToken: 'xbox-user-token-sentinel',
  xstsToken: 'xsts-token-sentinel',
  mcAccessToken: 'mc-access-token-sentinel',
  userHash: '0123456789abcdef',
};

const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): ProviderFixtureResponse => ({
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  body: JSON.stringify(body),
});

export const startMinecraftProviderFixture = async (): Promise<MinecraftProviderFixture> => {
  const { keyPem, certPem } = makeSelfSignedCert(PROVIDER_FIXTURE_CERT_NAMES);
  const sockets = new Set<net.Socket>();
  const recorded: ProviderFixtureRequest[] = [];
  let handler: ProviderFixtureHandler | null = null;
  let profile: ProviderFixtureProfile = { ...DEFAULT_PROFILE };

  const defaultResponse = (request: ProviderFixtureRequest): ProviderFixtureResponse => {
    if (request.path === '/consumers/oauth2/v2.0/token') {
      return jsonResponse(200, {
        token_type: 'Bearer',
        scope: 'XboxLive.signin',
        expires_in: 3600,
        access_token: DEFAULT_TOKENS.msAccessToken,
        refresh_token: DEFAULT_TOKENS.refreshToken,
      });
    }
    if (request.path === '/user/authenticate') {
      return jsonResponse(200, {
        Token: DEFAULT_TOKENS.xboxToken,
        DisplayClaims: { xui: [{ uhs: DEFAULT_TOKENS.userHash }] },
      });
    }
    if (request.path === '/xsts/authorize') {
      return jsonResponse(200, {
        Token: DEFAULT_TOKENS.xstsToken,
        DisplayClaims: { xui: [{ uhs: DEFAULT_TOKENS.userHash }] },
      });
    }
    if (request.path === '/authentication/login_with_xbox') {
      return jsonResponse(200, {
        access_token: DEFAULT_TOKENS.mcAccessToken,
        token_type: 'Bearer',
        expires_in: 86400,
      });
    }
    if (request.path === '/minecraft/profile') {
      return jsonResponse(200, { id: profile.id, name: profile.name, skins: [] });
    }
    return jsonResponse(404, { error: 'not_found' });
  };

  const handleSocket = (socket: tls.TLSSocket): void => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const sni = typeof socket.servername === 'string' ? socket.servername : null;
    const tlsVersion = typeof socket.getProtocol === 'function' ? socket.getProtocol() : null;
    let buffer = Buffer.alloc(0);
    let handled = false;

    const onData = (chunk: Buffer): void => {
      if (handled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (buffer.length > 32 * 1024) socket.destroy();
        return;
      }
      const lines = buffer.subarray(0, headerEnd).toString('utf8').split('\r\n');
      const requestLine = lines[0] ?? '';
      const match = /^(GET|POST) (\S+) HTTP\/1\.[01]$/u.exec(requestLine);
      if (match?.[1] === undefined || match[2] === undefined) {
        socket.destroy();
        return;
      }
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
      }
      const contentLength = Number(headers['content-length'] ?? '0');
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + contentLength) return;
      handled = true;
      const requestBody = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
      const pathOnly = match[2].split('?')[0] ?? match[2];
      const request: ProviderFixtureRequest = {
        method: match[1],
        host: headers.host ?? '',
        path: pathOnly,
        headers,
        body: requestBody,
        sni,
        tlsVersion,
      };
      recorded.push(request);
      socket.removeListener('data', onData);

      void (async () => {
        let response: ProviderFixtureResponse | null;
        try {
          response = handler === null ? defaultResponse(request) : await handler(request);
        } catch {
          response = { status: 500, body: '{}' };
        }
        if (response === null) response = defaultResponse(request);
        if (socket.destroyed || socket.closed) return;
        if (response.hold !== undefined) await response.hold;
        if (socket.destroyed || socket.closed) return;
        if (response.silent === true) return;
        if (response.destroy === true) {
          socket.destroy();
          return;
        }
        const status = response.status ?? 200;
        const bodyBuffer =
          response.body === undefined
            ? Buffer.alloc(0)
            : Buffer.isBuffer(response.body)
              ? response.body
              : Buffer.from(response.body, 'utf8');
        const responseHeaders: Record<string, string> = {
          'Content-Type': 'application/json; charset=utf-8',
        };
        Object.assign(responseHeaders, response.headers);
        responseHeaders['Content-Length'] = String(bodyBuffer.length);
        responseHeaders.Connection = 'close';
        const head = Buffer.from(
          [
            `HTTP/1.1 ${status} Fixture`,
            ...Object.entries(responseHeaders).map(([name, value]) => `${name}: ${value}`),
            '',
            '',
          ].join('\r\n'),
          'utf8',
        );
        socket.end(Buffer.concat([head, bodyBuffer]));
      })();
    };

    socket.on('data', onData);
  };

  const server = tls.createServer(
    { key: keyPem, cert: certPem, minVersion: 'TLSv1.2' },
    handleSocket,
  );
  server.on('tlsClientError', () => undefined);
  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  // SAFETY: the fixture just bound a loopback TCP port, so address() is AddressInfo.
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    certPem,
    requests: () => [...recorded],
    reset: () => {
      recorded.length = 0;
      handler = null;
      profile = { ...DEFAULT_PROFILE };
    },
    setHandler: (next) => {
      handler = next;
    },
    setProfile: (next) => {
      profile = { ...next };
    },
    tokens: () => ({ ...DEFAULT_TOKENS }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
