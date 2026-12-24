/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import http from 'node:http';
import express from 'express';
import request from 'supertest';
import {
  isPlayerManagementProtectedPath,
  isPlayerManagementSubtree,
  matchPlayerManagementRawCandidate,
  playerManagementIngress,
} from './player-management.ingress';

const ORIGIN = 'https://app.example';
const VALID_ID = '22222222-2222-4222-8222-222222222222';
const ONLINE = `/api/servers/${VALID_ID}/player-management/online`;
const WHITELIST = `/api/servers/${VALID_ID}/player-management/whitelist`;

const makeApp = (
  enabled: boolean,
  origin = ORIGIN,
): {
  app: express.Express;
  trap: () => number;
} => {
  const app = express();
  let trapCalls = 0;
  app.use(playerManagementIngress(enabled, origin));
  app.use(express.json());
  app.use((req, res, next) => {
    trapCalls += 1;
    next();
  });
  app.all('*path', (req, res) => {
    res.json({ reached: true, path: req.path });
  });
  return { app, trap: () => trapCalls };
};

const expectBodyless404 = (response: request.Response): void => {
  expect(response.status).toBe(404);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.text ?? '').toBe('');
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
  expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  expect(response.headers['access-control-allow-methods']).toBeUndefined();
  expect(response.headers['access-control-allow-headers']).toBeUndefined();
};

const expectFixedJson = (
  response: request.Response,
  status: number,
  error: string,
  message: string,
): void => {
  expect(response.status).toBe(status);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(response.body).toEqual({ statusCode: status, error, message });
};

const rawGet = async (
  app: express.Express,
  path: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> => {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('test server did not bind'));
        return;
      }
      const client = http.request(
        { host: '127.0.0.1', port: address.port, path, method: 'GET' },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            body += chunk;
          });
          response.on('end', () => {
            server.close();
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body,
            });
          });
        },
      );
      client.on('error', (error) => {
        server.close();
        reject(error);
      });
      client.end();
    });
  });
};

describe('player management ingress classifier', () => {
  it('fences the dedicated subtree including aliases but not neighbors', () => {
    for (const path of [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/',
      '/api/servers/abc/player-management/online',
      '/api/servers/abc/player-management/roster',
      `/api/servers/${VALID_ID}/player-management/whitelist`,
      '/API/servers/abc/Player-Management/roster',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement/online',
      '/api/servers/abc/player-management%2Fonline',
      '/api/servers/abc%2Fdef/player-management/online',
      '/api/servers/abc/player-management%5Conline',
      '/api/servers/abc/./player-management/online',
      '/api/servers/abc/x/../player-management/online',
      '/api/foo/../servers/abc/player-management/online',
      '/api/servers/abc/player-management/online?x=1',
      '/api/servers/abc/player-management/status',
      '/api/servers/abc/player-management/write',
      '/api/servers/abc/player-management/online/extra',
      '/api/servers/%/player-management/online',
      '/api/servers/%E0%A4%A/player%2Dmanagement/online',
    ]) {
      expect(isPlayerManagementProtectedPath(path)).toBe(true);
      expect(isPlayerManagementSubtree(path)).toBe(true);
    }
    for (const path of [
      '/api/servers/abc/players/summary',
      '/api/servers/abc/players/events',
      '/api/servers/abc/console',
      '/api/servers/abc/schedule',
      '/api/servers/abc/player-managementx',
      '/api/servers/abc/player-management-x',
      '/api/servers/abc/player-management-other',
      '/api/servers/abc/player-managementish/roster',
      '/api/servers/player-management',
      '/api/servers//player-management',
      '/api/player-management',
      '/api/servers/abc/management',
      '/health',
      '/api/info',
    ]) {
      expect(isPlayerManagementProtectedPath(path)).toBe(false);
      expect(isPlayerManagementSubtree(path)).toBe(false);
    }
  });

  it('matches only the exact raw lower-case candidate shape', () => {
    expect(matchPlayerManagementRawCandidate(ONLINE)).toEqual({
      serverId: VALID_ID,
      kind: 'roster.list',
    });
    expect(matchPlayerManagementRawCandidate(`${ONLINE}?`)).toEqual({
      serverId: VALID_ID,
      kind: 'roster.list',
    });
    expect(matchPlayerManagementRawCandidate(WHITELIST)).toEqual({
      serverId: VALID_ID,
      kind: 'whitelist.list',
    });
    expect(matchPlayerManagementRawCandidate('/api/servers/abc/player-management/online')).toEqual({
      serverId: 'abc',
      kind: 'roster.list',
    });
    for (const path of [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/',
      '/api/servers/abc/player-management/status',
      '/api/servers/abc/player-management/online/',
      '/api/servers/abc/player-management/online/extra',
      `/API/servers/${VALID_ID}/player-management/online`,
      `/api/servers/${VALID_ID}/Player-Management/online`,
      `/api/servers/${VALID_ID}/player-management/ONLINE`,
      `/api/servers/${VALID_ID}/player%2Dmanagement/online`,
      `/api/servers/${VALID_ID}/player-management%2Fonline`,
      `/api/servers/${VALID_ID}%2Fplayer-management/online`,
      '/api/servers/./player-management/online',
      '/api/servers/../player-management/online',
      `/api/servers/${VALID_ID}\\x/player-management/online`,
      `/api/servers/${VALID_ID}/player-management/roster`,
    ]) {
      expect(matchPlayerManagementRawCandidate(path)).toBeNull();
    }
  });
});

describe('player management ingress handler', () => {
  it('returns uniform bodyless no-store 404 for the whole subtree when off', async () => {
    const { app, trap } = makeApp(false);
    const paths = [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/online',
      `/api/servers/${VALID_ID}/player-management/whitelist`,
      '/api/servers/not-a-uuid/player-management/status',
      '/API/servers/abc/Player-Management/online',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement/online',
      `/api/servers/${VALID_ID}%2Fabc/player-management/online`,
      '/api/servers/abc/%E0%A4%A/player-management/online',
      '/api/servers/abc/./player-management/online',
      '/api/servers/abc/player-management/online?x=1',
    ];
    for (const path of paths) {
      const get = await request(app).get(path);
      expectBodyless404(get);
      const post = await request(app)
        .post(path)
        .set('Content-Type', 'application/json')
        .send('{bad');
      expectBodyless404(post);
      const head = await request(app).head(path);
      expectBodyless404(head);
      const options = await request(app)
        .options(path)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET');
      expectBodyless404(options);
    }
    expect(trap()).toBe(0);
  });

  it('reads the boot flag from the environment when not injected (invalid is off)', async () => {
    const previous = process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
    const previousOrigin = process.env.CORS_ORIGIN;
    process.env.CORS_ORIGIN = ORIGIN;
    try {
      for (const [value, expectedStatus] of [
        [undefined, 404],
        ['false', 404],
        ['invalid', 404],
        ['TRUE', 404],
        ['true', 200],
      ] as const) {
        if (value === undefined) delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
        else process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = value;
        const app = express();
        app.use(playerManagementIngress());
        app.all('*path', (_req, res) => {
          res.json({ reached: true });
        });
        const response = await request(app).get(ONLINE);
        expect(response.status).toBe(expectedStatus);
        if (expectedStatus === 404) expectBodyless404(response);
        else expect(response.body).toEqual({ reached: true });
      }
    } finally {
      if (previous === undefined) delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
      else process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = previous;
      if (previousOrigin === undefined) delete process.env.CORS_ORIGIN;
      else process.env.CORS_ORIGIN = previousOrigin;
    }
  });

  it('leaves neighbor routes untouched in both states', async () => {
    for (const enabled of [false, true]) {
      const { app, trap } = makeApp(enabled);
      const paths = [
        '/api/servers/abc/players/summary',
        '/api/servers/abc/console',
        '/api/servers/abc/schedule',
        '/api/servers/abc/player-managementx',
        '/api/servers/abc/player-management-x',
        '/api/info',
      ];
      for (const path of paths) {
        const response = await request(app).get(path);
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ reached: true, path });
        expect(response.headers['cache-control']).toBeUndefined();
      }
      expect(trap()).toBe(paths.length);
    }
  });

  it('on-shape allowed GET passes after validating zero-body framing and query', async () => {
    const { app, trap } = makeApp(true);
    const ok = await request(app).get(ONLINE);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body).toEqual({ reached: true, path: ONLINE });
    const okExplicit = await request(app)
      .get(ONLINE)
      .set('Content-Length', '0')
      .set('Content-Encoding', 'identity');
    expect(okExplicit.status).toBe(200);
    expect(trap()).toBe(2);
  });

  it('returns fixed 400 at ingress for bad plain ID/query/framing/override before downstream', async () => {
    const { app, trap } = makeApp(true);
    const queries = [
      '/api/servers/not-a-uuid/player-management/online',
      '/api/servers/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/player-management/online',
      `/api/servers/${VALID_ID}/player-management/online?x=1`,
      `/api/servers/${VALID_ID}/player-management/online?&`,
      `/api/servers/${VALID_ID}/player-management/whitelist?a`,
    ];
    for (const path of queries) {
      const response = await request(app).get(path);
      expectFixedJson(response, 400, 'BAD_REQUEST', 'Invalid player read request');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
    const framingCases = [
      request(app).get(ONLINE).set('Content-Length', '1').send('x'),
      request(app).get(ONLINE).set('Content-Length', '00'),
      request(app).get(ONLINE).set('Transfer-Encoding', 'chunked'),
      request(app).get(ONLINE).set('Content-Encoding', 'gzip'),
      request(app).get(ONLINE).set('Content-Encoding', 'identity, identity'),
      request(app).get(ONLINE).set('X-HTTP-Method-Override', 'GET'),
      request(app).get(ONLINE).set('X-HTTP-Method', 'POST'),
      request(app).get(ONLINE).set('X-Method-Override', 'DELETE'),
    ];
    for (const pending of framingCases) {
      const response = await pending;
      expectFixedJson(response, 400, 'BAD_REQUEST', 'Invalid player read request');
    }
    expect(trap()).toBe(0);
  });

  it('returns fixed 400 before Origin/auth even with bad Origin and bad query', async () => {
    const { app, trap } = makeApp(true);
    const response = await request(app)
      .get(`/api/servers/${VALID_ID}/player-management/online?x=1`)
      .set('Origin', 'https://evil.example');
    expectFixedJson(response, 400, 'BAD_REQUEST', 'Invalid player read request');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(trap()).toBe(0);
  });

  it('returns fixed 403 for a disallowed Origin on an otherwise valid GET', async () => {
    const { app, trap } = makeApp(true);
    for (const origin of ['https://evil.example', 'null', `${ORIGIN}/extra`, '']) {
      const response = await request(app).get(ONLINE).set('Origin', origin);
      expectFixedJson(response, 403, 'FORBIDDEN', 'Player read forbidden');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
      expect(response.headers.vary).toBeUndefined();
    }
    expect(trap()).toBe(0);
  });

  it('grants exact canonical-origin credentials and exposure on admitted GET', async () => {
    const { app, trap } = makeApp(true);
    const response = await request(app).get(ONLINE).set('Origin', ORIGIN);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers.vary).toContain('Origin');
    expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
    expect(trap()).toBe(1);
  });

  it('permits same-origin and no-Origin GET without extra CORS approval', async () => {
    const { app, trap } = makeApp(true);
    const same = await request(app)
      .get(ONLINE)
      .set('Host', 'api.internal.test')
      .set('Origin', 'http://api.internal.test');
    expect(same.status).toBe(200);
    expect(same.headers['access-control-allow-origin']).toBeUndefined();
    const noOrigin = await request(app).get(WHITELIST);
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers['access-control-allow-origin']).toBeUndefined();
    expect(trap()).toBe(2);
  });

  it('handles valid preflight as a 204 with exact allowed method/header and Vary', async () => {
    const { app, trap } = makeApp(true);
    for (const requestedHeaders of [undefined, 'X-Request-Id', 'x-request-id']) {
      const pending = request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET');
      if (requestedHeaders !== undefined) {
        pending.set('Access-Control-Request-Headers', requestedHeaders);
      }
      const response = await pending;
      expect(response.status).toBe(204);
      expect(response.text ?? '').toBe('');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers['access-control-allow-methods']).toBe('GET');
      expect(response.headers['access-control-allow-headers']).toBe('X-Request-Id');
      expect(response.headers.vary).toContain('Origin');
      expect(response.headers.vary).toContain('Access-Control-Request-Method');
      expect(response.headers.vary).toContain('Access-Control-Request-Headers');
    }
    const withBodyHeaders = await request(app)
      .options(ONLINE)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Content-Length', '0')
      .set('Content-Encoding', 'identity');
    expect(withBodyHeaders.status).toBe(204);
    expect(trap()).toBe(0);
  });

  it('returns bodyless 404 without allow headers for every invalid preflight', async () => {
    const { app, trap } = makeApp(true);
    const invalidPreflights = [
      request(app)
        .options('/api/servers/not-a-uuid/player-management/online')
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET'),
      request(app)
        .options(ONLINE)
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'GET'),
      request(app).options(ONLINE).set('Access-Control-Request-Method', 'GET'),
      request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'POST'),
      request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'Authorization'),
      request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'X-Request-Id, X-Other'),
      request(app)
        .options(`${ONLINE}?x=1`)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET'),
      request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET')
        .set('Content-Length', '1')
        .send('x'),
      request(app)
        .options(ONLINE)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET')
        .set('X-HTTP-Method-Override', 'GET'),
      request(app)
        .options('/API/servers/abc/Player-Management/online')
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET'),
      request(app)
        .options(`/api/servers/${VALID_ID}/player-management/online/`)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET'),
    ];
    for (const pending of invalidPreflights) {
      expectBodyless404(await pending);
    }
    expect(trap()).toBe(0);
  });

  it('returns bodyless 404 for unsupported methods, HEAD, aliases and unknown paths', async () => {
    const { app, trap } = makeApp(true);
    const aliasPaths = [
      `/API/servers/${VALID_ID}/player-management/online`,
      `/api/servers/${VALID_ID}/Player-Management/online`,
      `/api/servers/${VALID_ID}/player-management/status`,
      `/api/servers/${VALID_ID}/player-management/write`,
      `/api/servers/${VALID_ID}/player-management/online/`,
      `/api/servers/${VALID_ID}/player-management/online/extra`,
      `/api/servers/${VALID_ID}/player-management`,
      `/api/servers/${VALID_ID}%2Fabc/player-management/online`,
      `/api/servers/${VALID_ID}/player%2Dmanagement/online`,
      `/api/servers/${VALID_ID}/player-management/online%2Fextra`,
      `/api/servers/${VALID_ID}/player-management%2Fonline`,
      '/api/servers/%E0%A4%A/player-management/online',
    ];
    for (const path of aliasPaths) {
      const response = await request(app).get(path);
      expectBodyless404(response);
    }
    for (const method of ['post', 'put', 'patch', 'delete', 'head'] as const) {
      const response =
        method === 'post' || method === 'put' || method === 'patch'
          ? await request(app)[method](ONLINE).send('{bad')
          : await request(app)[method](ONLINE);
      expectBodyless404(response);
    }
    const headExplicit = await request(app).head(WHITELIST).set('Origin', ORIGIN);
    expectBodyless404(headExplicit);
    const optionsAlias = await request(app)
      .options(`/API/servers/${VALID_ID}/Player-Management/online`)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET');
    expectBodyless404(optionsAlias);
    expect(trap()).toBe(0);
  });

  it('fences raw dot-segment and percent-encoded dot aliases at the handler', async () => {
    const { app, trap } = makeApp(true);
    for (const path of [
      `/api/servers/${VALID_ID}/./player-management/online`,
      `/api/servers/${VALID_ID}/x/../player-management/online`,
      `/api/foo/../servers/${VALID_ID}/player-management/online`,
    ]) {
      const response = await rawGet(app, path);
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toBe('');
    }
    expect(trap()).toBe(0);
  });
});
