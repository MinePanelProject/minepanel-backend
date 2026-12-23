/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import express from 'express';
import request from 'supertest';
import {
  isPlayerManagementSubtree,
  normalizePlayerManagementPath,
  playerManagementIngress,
} from './player-management.ingress';

const makeApp = (enabled: boolean): { app: express.Express; trap: () => number } => {
  const app = express();
  let trapCalls = 0;
  // Same order as main.ts: feature ingress before the body parser, then routes.
  app.use(playerManagementIngress(enabled));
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

describe('player management ingress matcher', () => {
  it('matches only the canonical dedicated subtree', () => {
    for (const path of [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/',
      '/api/servers/abc/player-management/roster',
      '/api/servers/abc/player-management/whitelist/list',
      '/api/servers/not-a-uuid/player-management',
      '/API/servers/abc/Player-Management/roster',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement',
      '/api/servers/abc/player-management?x=1',
      '/api/servers/%E0%A4%A/player-management',
    ]) {
      expect(isPlayerManagementSubtree(path)).toBe(true);
    }
    expect(normalizePlayerManagementPath('/API/servers/abc/Player-Management/?x=1')).toBe(
      '/api/servers/abc/player-management/',
    );
  });

  it('never matches neighbor routes or other subtrees', () => {
    for (const path of [
      '/api/servers/abc/players/summary',
      '/api/servers/abc/players/events',
      '/api/servers/abc/console',
      '/api/servers/abc/schedule',
      '/api/servers/abc/player-managementx',
      '/api/servers/abc/player-management-other',
      '/api/servers/abc/player-managementish/roster',
      '/api/servers/abc/management',
      '/api/servers/player-management',
      '/api/player-management',
      '/health',
      '/api/info',
    ]) {
      expect(isPlayerManagementSubtree(path)).toBe(false);
    }
    expect(normalizePlayerManagementPath('/api/servers/abc/console')).toBeNull();
  });
});

describe('player management ingress handler', () => {
  it('returns a uniform bodyless no-store 404 for the whole subtree when off', async () => {
    const { app, trap } = makeApp(false);
    const paths = [
      '/api/servers/abc/player-management',
      '/api/servers/abc/player-management/whitelist',
      '/api/servers/not-a-uuid/player-management/roster',
      '/API/servers/abc/Player-Management/',
      '/api/servers//abc//player-management/',
      '/api/servers/abc/player%2Dmanagement',
      '/api/servers/abc/player-management/roster?x=1',
    ];
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const) {
      for (const path of paths) {
        const response =
          method === 'post' || method === 'put' || method === 'patch'
            ? await request(app)[method](path).set('Content-Type', 'application/json').send('{bad')
            : await request(app)[method](path).set('Cookie', 'access_token=forged');
        expect(response.status).toBe(404);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.text ?? '').toBe('');
        expect(response.headers.allow).toBeUndefined();
      }
    }
    // Preflight and non-standard methods are swallowed without reaching routes.
    const preflight = await request(app)
      .options('/api/servers/abc/player-management/roster')
      .set('Origin', 'https://app.example')
      .set('Access-Control-Request-Method', 'GET');
    expect(preflight.status).toBe(404);
    expect(preflight.headers['cache-control']).toBe('no-store');
    expect(preflight.text).toBe('');
    const override = await request(app)
      .get('/api/servers/abc/player-management')
      .set('X-HTTP-Method-Override', 'PROPFIND');
    expect(override.status).toBe(404);
    expect(override.text).toBe('');
    expect(trap()).toBe(0);
  });

  it('passes the subtree through when enabled without adding any route', async () => {
    const { app, trap } = makeApp(true);
    const response = await request(app).get('/api/servers/abc/player-management').expect(200);
    expect(response.body).toEqual({ reached: true, path: '/api/servers/abc/player-management' });
    expect(trap()).toBe(1);
  });

  it('leaves neighbor routes untouched in both states', async () => {
    for (const enabled of [false, true]) {
      const { app, trap } = makeApp(enabled);
      for (const path of [
        '/api/servers/abc/players/summary',
        '/api/servers/abc/console',
        '/api/servers/abc/schedule',
        '/api/servers/abc/player-managementx',
        '/api/info',
      ]) {
        const response = await request(app).get(path);
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ reached: true, path });
      }
      expect(trap()).toBe(5);
    }
  });

  it('reads the boot flag from the environment when not injected', async () => {
    const previous = process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
    try {
      for (const [value, expectedStatus] of [
        [undefined, 404],
        ['false', 404],
        ['invalid', 404],
        ['true', 200],
      ] as const) {
        if (value === undefined) delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
        else process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = value;
        const app = express();
        app.use(playerManagementIngress());
        app.all('*path', (_req, res) => {
          res.json({ reached: true });
        });
        const response = await request(app).get('/api/servers/abc/player-management');
        expect(response.status).toBe(expectedStatus);
      }
    } finally {
      if (previous === undefined) delete process.env.SERVER_PLAYER_MANAGEMENT_ENABLED;
      else process.env.SERVER_PLAYER_MANAGEMENT_ENABLED = previous;
    }
  });
});
