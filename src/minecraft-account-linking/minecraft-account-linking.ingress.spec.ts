/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
import express from 'express';
import { getCanonicalCorsOrigin } from 'src/common/cors-origin';
import request from 'supertest';
import {
  isMinecraftAccountLinkingProtectedPath,
  MINECRAFT_ACCOUNT_LINKING_JSON_LIMIT_BYTES,
  type MinecraftAccountLinkingIngressOptions,
  minecraftAccountLinkingCorsDelegate,
  minecraftAccountLinkingIngress,
} from './minecraft-account-linking.ingress';

const ORIGIN = 'https://panel.example.com';

const buildApp = (options: MinecraftAccountLinkingIngressOptions) => {
  const app = express();
  app.use(minecraftAccountLinkingIngress({ canonicalOrigin: ORIGIN, ...options }));
  app.use(express.json());
  app.use((req, res) => {
    res.status(200).json({
      reached: true,
      method: req.method,
      path: req.path,
      body: req.body ?? null,
      userId: null,
    });
  });
  return app;
};

const expectFeatureHeaders = (res: request.Response): void => {
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
};

describe('minecraft account linking ingress', () => {
  it('detects the protected subtree across encoded, case and dot aliases only', () => {
    for (const path of [
      '/api/me/minecraft-account',
      '/api/me/minecraft-account/unlink',
      '/API/Me/Minecraft-Account/UNLINK',
      '/%61pi/me/minecraft-account',
      '/api/me/x/../minecraft-account',
      '/api%5cme%5cminecraft-account',
      '/api//me/minecraft-account',
    ]) {
      expect(isMinecraftAccountLinkingProtectedPath(path)).toBe(true);
    }
    for (const path of [
      '/api/me',
      '/api/me/minecraft-accounting',
      '/api/me/minecraft-account-extra',
      '/api/me/x-minecraft-account',
      '/api/info',
    ]) {
      expect(isMinecraftAccountLinkingProtectedPath(path)).toBe(false);
    }
  });

  it('returns uniform bodyless no-store 404 across methods and aliases when off', async () => {
    const app = buildApp({ enabled: false });
    const paths = [
      '/api/me/minecraft-account',
      '/api/me/minecraft-account/unlink',
      '/api/me/minecraft-account/callback',
      '/API/ME/MINECRAFT-ACCOUNT/status',
      '/api/me/x/../minecraft-account/start',
      '/api/me/minecraft-account?query=1',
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
    const head = await request(app).head('/api/me/minecraft-account');
    expect(head.status).toBe(404);
    expect(head.text ?? '').toBe('');
    expectFeatureHeaders(head);
    const neighbor = await request(app).get('/api/me/minecraft-accounting');
    expect(neighbor.status).toBe(200);
    expect(neighbor.body.reached).toBe(true);
  });

  it('passes admitted GET status and no-store/CORS headers when enabled', async () => {
    const app = buildApp({ enabled: true });
    const response = await request(app).get('/api/me/minecraft-account').set('Origin', ORIGIN);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      reached: true,
      method: 'GET',
      path: '/api/me/minecraft-account',
      body: null,
      userId: null,
    });
    expectFeatureHeaders(response);
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
  });

  it('accepts JSON POSTs, enforces exact Origin/Fetch Metadata and body limits', async () => {
    const app = buildApp({ enabled: true });
    const ok = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json; charset=utf-8')
      .send({ expectedLinkId: 'a', proof: { kind: 'password', password: 'b' } });
    expect(ok.status).toBe(200);
    expect(ok.body.body).toEqual({
      expectedLinkId: 'a',
      proof: { kind: 'password', password: 'b' },
    });
    expectFeatureHeaders(ok);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);

    const cli = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Content-Type', 'application/json')
      .send({ ok: true });
    expect(cli.status).toBe(200);

    const foreign = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', 'https://evil.example')
      .set('Content-Type', 'application/json')
      .send({ ok: true });
    expect(foreign.status).toBe(403);
    expect(foreign.body.error).toBe('CsrfOriginForbidden');
    expectFeatureHeaders(foreign);

    const nullOrigin = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', 'null')
      .set('Content-Type', 'application/json')
      .send({ ok: true });
    expect(nullOrigin.status).toBe(403);
    expectFeatureHeaders(nullOrigin);

    const browserNoOrigin = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Sec-Fetch-Mode', 'cors')
      .set('Content-Type', 'application/json')
      .send({ ok: true });
    expect(browserNoOrigin.status).toBe(403);
    expectFeatureHeaders(browserNoOrigin);

    const wrongType = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'text/plain')
      .send('{}');
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error).toBe('ValidationError');
    expectFeatureHeaders(wrongType);
    expect(wrongType.headers['access-control-allow-origin']).toBe(ORIGIN);

    const malformed = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Content-Type', 'application/json')
      .send('{"broken"');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBe('ValidationError');
    expectFeatureHeaders(malformed);

    const encoded = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send('{}');
    expect(encoded.status).toBe(400);
    expectFeatureHeaders(encoded);
    expect(encoded.headers['access-control-allow-origin']).toBe(ORIGIN);

    const oversizedBody = JSON.stringify({
      pad: 'x'.repeat(MINECRAFT_ACCOUNT_LINKING_JSON_LIMIT_BYTES),
    });
    expect(Buffer.byteLength(oversizedBody, 'utf8')).toBeGreaterThan(
      MINECRAFT_ACCOUNT_LINKING_JSON_LIMIT_BYTES,
    );
    const oversized = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Content-Type', 'application/json')
      .send(oversizedBody);
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toBe('ValidationError');
    expectFeatureHeaders(oversized);
    expect(oversized.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('rejects query strings, GET body framing and HEAD on enabled routes', async () => {
    const app = buildApp({ enabled: true });
    const query = await request(app).get('/api/me/minecraft-account?x=1');
    expect(query.status).toBe(400);
    expect(query.body.error).toBe('ValidationError');
    expectFeatureHeaders(query);

    const postQuery = await request(app)
      .post('/api/me/minecraft-account/unlink')
      .query({ x: '1' })
      .set('Content-Type', 'application/json')
      .send({});
    expect(postQuery.status).toBe(400);
    expectFeatureHeaders(postQuery);

    const bodyFraming = await request(app)
      .get('/api/me/minecraft-account')
      .set('Content-Encoding', 'gzip');
    expect(bodyFraming.status).toBe(400);
    expectFeatureHeaders(bodyFraming);

    const headStatus = await request(app).head('/api/me/minecraft-account');
    expect(headStatus.status).toBe(404);
    expect(headStatus.text ?? '').toBe('');
    expectFeatureHeaders(headStatus);

    const headCallback = await request(app).head('/api/me/minecraft-account/callback');
    expect(headCallback.status).toBe(404);
    expect(headCallback.text ?? '').toBe('');
    expectFeatureHeaders(headCallback);
  });

  it('does not short-circuit provider routes before Origin, CSRF, CORS or parsing', async () => {
    const app = buildApp({ enabled: true, providerEnabled: false });
    const routes: Array<['get' | 'post', string]> = [
      ['post', '/api/me/minecraft-account/start'],
      ['post', '/api/me/minecraft-account/preview'],
      ['post', '/api/me/minecraft-account/confirm'],
    ];
    for (const [method, path] of routes) {
      const foreign = await request(app)
        [method](path)
        .set('Origin', 'https://evil.example')
        .set('Content-Type', 'application/json')
        .send('{}');
      expect(foreign.status).toBe(403);
      expect(foreign.body.error).toBe('CsrfOriginForbidden');
      expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
      expectFeatureHeaders(foreign);

      const nonJson = await request(app)
        [method](path)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'text/plain')
        .send('not-json');
      expect(nonJson.status).toBe(400);
      expect(nonJson.body.error).toBe('ValidationError');
      expect(nonJson.headers['access-control-allow-origin']).toBe(ORIGIN);
      expectFeatureHeaders(nonJson);

      const admitted = await request(app)
        [method](path)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'application/json')
        .send({});
      expect(admitted.status).toBe(200);
      expect(admitted.body.reached).toBe(true);
      expect(admitted.headers['access-control-allow-origin']).toBe(ORIGIN);
    }
    const callback = await request(app).get('/api/me/minecraft-account/callback?code=x&state=y');
    expect(callback.status).toBe(200);
    expect(callback.body.reached).toBe(true);
    expect(callback.headers['access-control-allow-origin']).toBeUndefined();

    const providerPreflight = await request(app)
      .options('/api/me/minecraft-account/start')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(providerPreflight.status).toBe(404);
    expect(providerPreflight.text).toBe('');
    expectFeatureHeaders(providerPreflight);

    const enabledApp = buildApp({ enabled: true, providerEnabled: true });
    const enabledPreflight = await request(enabledApp)
      .options('/api/me/minecraft-account/preview')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(enabledPreflight.status).toBe(204);
    expect(enabledPreflight.headers['access-control-allow-origin']).toBe(ORIGIN);

    const wrongMethod = await request(app).get('/api/me/minecraft-account/start');
    expect(wrongMethod.status).toBe(404);
    expectFeatureHeaders(wrongMethod);
    const unknownAlias = await request(app).get('/api/me/minecraft-account/status');
    expect(unknownAlias.status).toBe(404);
    expectFeatureHeaders(unknownAlias);
  });

  it('permits only exact credentialed CORS preflight and rejects callback preflight', async () => {
    const app = buildApp({ enabled: true });
    const preflight = await request(app)
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(preflight.status).toBe(204);
    expectFeatureHeaders(preflight);
    expect(preflight.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');
    expect(preflight.headers['access-control-allow-methods']).toBe('POST');
    expect(preflight.headers['access-control-allow-headers']).toBe('Content-Type');

    const getPreflight = await request(app)
      .options('/api/me/minecraft-account')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET');
    expect(getPreflight.status).toBe(204);

    const foreignOrigin = await request(app)
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type');
    expect(foreignOrigin.status).toBe(404);
    expect(foreignOrigin.text).toBe('');
    expectFeatureHeaders(foreignOrigin);

    const wrongMethod = await request(app)
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'DELETE');
    expect(wrongMethod.status).toBe(404);
    expect(wrongMethod.text).toBe('');
    expectFeatureHeaders(wrongMethod);

    const wrongHeader = await request(app)
      .options('/api/me/minecraft-account/unlink')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization');
    expect(wrongHeader.status).toBe(404);
    expect(wrongHeader.text).toBe('');
    expectFeatureHeaders(wrongHeader);

    const callbackPreflight = await request(app)
      .options('/api/me/minecraft-account/callback')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET');
    expect(callbackPreflight.status).toBe(404);
    expectFeatureHeaders(callbackPreflight);
  });

  it('bypasses the shared CORS policy only for the protected subtree', () => {
    const shared = { marker: true };
    const delegate = minecraftAccountLinkingCorsDelegate(shared);
    const collect = (path: string) => {
      let outcome: unknown;
      delegate(
        { originalUrl: path, url: path } as Parameters<typeof delegate>[0],
        (error, options) => {
          expect(error).toBeNull();
          outcome = options;
        },
      );
      return outcome;
    };
    expect(collect('/api/me/minecraft-account/unlink')).toEqual({ origin: false });
    expect(collect('/api/notifications')).toBe(shared);
  });

  it('resolves the canonical CORS origin from configuration by default', () => {
    const previous = process.env.CORS_ORIGIN;
    process.env.CORS_ORIGIN = 'https://pwa.example.com';
    try {
      expect(getCanonicalCorsOrigin({ get: (key, fallback) => process.env[key] ?? fallback })).toBe(
        'https://pwa.example.com',
      );
    } finally {
      if (previous === undefined) delete process.env.CORS_ORIGIN;
      else process.env.CORS_ORIGIN = previous;
    }
  });
});
