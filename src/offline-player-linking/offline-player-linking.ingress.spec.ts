/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
import express, { type Request } from 'express';
import request from 'supertest';
import {
  isOfflinePlayerLinkingProtectedPath,
  OFFLINE_PLAYER_LINKING_JSON_LIMIT_BYTES,
  type OfflinePlayerLinkingIngressOptions,
  offlinePlayerLinkingCorsDelegate,
  offlinePlayerLinkingIngress,
} from './offline-player-linking.ingress';
import { OfflinePlayerRateLimiter } from './offline-player-linking.rate-limit';

const ORIGIN = 'https://panel.example.com';

const buildApp = (options: OfflinePlayerLinkingIngressOptions) => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(offlinePlayerLinkingIngress({ canonicalOrigin: ORIGIN, ...options }));
  app.use(express.json());
  app.use((req, res) => {
    res.status(200).json({
      reached: true,
      method: req.method,
      path: req.path,
      body: req.body ?? null,
    });
  });
  return app;
};

const expectFeatureHeaders = (res: request.Response): void => {
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
};

describe('offline player linking ingress', () => {
  it('detects the protected subtree across encoded, case and dot aliases only', () => {
    for (const path of [
      '/api/me/offline-player-links',
      '/api/me/offline-player-links/prepare',
      '/API/Me/Offline-Player-Links/CONFIRM',
      '/%61pi/me/offline-player-links',
      '/api/me/x/../offline-player-links',
      '/api%5cme%5coffline-player-links',
      '/api//me/offline-player-links//prepare',
      '/api/me/offline-player-links/',
    ]) {
      expect(isOfflinePlayerLinkingProtectedPath(path)).toBe(true);
    }
    for (const path of [
      '/api/me',
      '/api/me/offline-player-links-extra',
      '/api/me/minecraft-account',
      '/api/info',
    ]) {
      expect(isOfflinePlayerLinkingProtectedPath(path)).toBe(false);
    }
  });

  it('returns uniform bodyless no-store 404 across methods, aliases and encodings when off', async () => {
    const app = buildApp({ enabled: false });
    const paths = [
      '/api/me/offline-player-links',
      '/api/me/offline-player-links/prepare',
      '/api/me/offline-player-links/confirm',
      '/API/ME/OFFLINE-PLAYER-LINKS',
      '/api/me/x/../offline-player-links/prepare',
      '/%61pi/me/offline-player-links/confirm',
      '/api/me/offline-player-links?query=1',
      '/api/me/offline-player-links/prepare/',
    ];
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'options'] as const;
    for (const path of paths) {
      for (const method of methods) {
        const response = await request(app)[method](path).send({ probe: true });
        expect(response.status).toBe(404);
        expect(response.text).toBe('');
        expectFeatureHeaders(response);
      }
    }
    const head = await request(app).head('/api/me/offline-player-links');
    expect(head.status).toBe(404);
    expect(head.text ?? '').toBe('');
    expectFeatureHeaders(head);
    const neighbor = await request(app).get('/api/me/offline-player-links-extra');
    expect(neighbor.status).toBe(200);
    expect(neighbor.body.reached).toBe(true);
  });

  it('admits exact GET with no-store and canonical CORS headers when enabled', async () => {
    const app = buildApp({ enabled: true });
    const response = await request(app).get('/api/me/offline-player-links').set('Origin', ORIGIN);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      reached: true,
      method: 'GET',
      path: '/api/me/offline-player-links',
      body: null,
    });
    expectFeatureHeaders(response);
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
  });

  it('rejects non-canonical methods, queries, method overrides and body framing on GET', async () => {
    const app = buildApp({ enabled: true });
    const head = await request(app).head('/api/me/offline-player-links').set('Origin', ORIGIN);
    expect(head.status).toBe(404);
    expect(head.text ?? '').toBe('');
    const put = await request(app)
      .put('/api/me/offline-player-links')
      .set('Origin', ORIGIN)
      .send({});
    expect(put.status).toBe(404);
    expect(put.text).toBe('');
    expectFeatureHeaders(put);
    const query = await request(app)
      .get('/api/me/offline-player-links?serverId=x')
      .set('Origin', ORIGIN);
    expect(query.status).toBe(400);
    expect(query.body.error).toBe('ValidationError');
    expectFeatureHeaders(query);
    const override = await request(app)
      .get('/api/me/offline-player-links')
      .set('Origin', ORIGIN)
      .set('X-HTTP-Method-Override', 'POST');
    expect(override.status).toBe(400);
    const body = await request(app)
      .get('/api/me/offline-player-links')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .send({ probe: true });
    expect(body.status).toBe(400);
  });

  it('enforces exact Origin/Fetch Metadata on POST and allows Origin-less JSON CLI calls', async () => {
    const app = buildApp({ enabled: true });
    const ok = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json; charset=utf-8')
      .send({ action: 'unlink', linkId: '11111111-1111-4111-8111-111111111111' });
    expect(ok.status).toBe(200);
    expect(ok.body.body).toEqual({
      action: 'unlink',
      linkId: '11111111-1111-4111-8111-111111111111',
    });
    expectFeatureHeaders(ok);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);

    const cli = await request(app)
      .post('/api/me/offline-player-links/confirm')
      .set('Content-Type', 'application/json')
      .send({ intentId: 'x' });
    expect(cli.status).toBe(200);
    expect(cli.body.reached).toBe(true);

    const foreign = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', 'https://evil.example.com')
      .send({});
    expect(foreign.status).toBe(403);
    expect(foreign.body.error).toBe('CsrfOriginForbidden');
    expectFeatureHeaders(foreign);

    const browserNoOrigin = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Sec-Fetch-Mode', 'cors')
      .send({});
    expect(browserNoOrigin.status).toBe(403);

    const joinedOrigin = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', `${ORIGIN}, ${ORIGIN}`)
      .send({});
    expect(joinedOrigin.status).toBe(403);

    const gzip = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send({});
    expect(gzip.status).toBe(400);

    const textPlain = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'text/plain')
      .send('{}');
    expect(textPlain.status).toBe(400);

    const tooBig = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .send({ pad: 'x'.repeat(OFFLINE_PLAYER_LINKING_JSON_LIMIT_BYTES) });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toBe('ValidationError');
    expectFeatureHeaders(tooBig);
  });

  it('answers exact preflight requests and rejects everything else bodyless', async () => {
    const app = buildApp({ enabled: true });
    const ok = await request(app)
      .options('/api/me/offline-player-links/confirm')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(ok.headers['access-control-allow-methods']).toBe('POST');
    expect(ok.headers['access-control-allow-headers']).toBe('Content-Type');
    expectFeatureHeaders(ok);

    for (const build of [
      () =>
        request(app)
          .options('/api/me/offline-player-links/prepare')
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'GET'),
      () =>
        request(app)
          .options('/api/me/offline-player-links/prepare')
          .set('Origin', 'https://evil.example.com')
          .set('Access-Control-Request-Method', 'POST'),
      () =>
        request(app)
          .options('/api/me/offline-player-links/prepare')
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'authorization'),
      () =>
        request(app)
          .options('/api/me/offline-player-links/unknown')
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'POST'),
      () =>
        request(app)
          .options('/api/me/offline-player-links/prepare?x=1')
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'POST'),
    ]) {
      const response = await build();
      expect(response.status).toBe(404);
      expect(response.text ?? '').toBe('');
    }
  });

  it('applies the combined POST source budget ahead of the controller', async () => {
    const limiter = new OfflinePlayerRateLimiter();
    const app = buildApp({ enabled: true, sourceLimiter: limiter });
    for (let index = 0; index < 10; index += 1) {
      const path = index % 2 === 0 ? '/prepare' : '/confirm';
      const response = await request(app)
        .post(`/api/me/offline-player-links${path}`)
        .set('Origin', ORIGIN)
        .set('X-Forwarded-For', '198.51.100.10')
        .send({});
      expect(response.status).toBe(200);
    }
    const blocked = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('X-Forwarded-For', '198.51.100.10')
      .send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({
      statusCode: 429,
      error: 'RATE_LIMITED',
      message: 'Too many requests',
    });
    expect(blocked.headers['retry-after']).toBe('60');
    expectFeatureHeaders(blocked);
    const otherSource = await request(app)
      .post('/api/me/offline-player-links/prepare')
      .set('Origin', ORIGIN)
      .set('X-Forwarded-For', '198.51.100.11')
      .send({});
    expect(otherSource.status).toBe(200);
  });

  it('does not let the CORS delegate grant origin for the protected subtree', () => {
    const delegate = offlinePlayerLinkingCorsDelegate({ origin: ORIGIN });
    const outcomes: Array<{ origin: unknown }> = [];
    const run = (url: string): void => {
      // SAFETY: the delegate reads only originalUrl from the Express request.
      delegate({ originalUrl: url } as Request, (_error, options) => {
        const chosen = options as { origin?: unknown };
        outcomes.push({ origin: chosen.origin });
      });
    };
    run('/api/me/offline-player-links');
    run('/api/servers');
    expect(outcomes).toEqual([{ origin: false }, { origin: ORIGIN }]);
  });
});
