/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import http from 'node:http';
import express from 'express';
import request from 'supertest';
import { extensionsCorsDelegate, extensionsIngress } from './extensions.ingress';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const ORIGIN = 'https://panel.example.com';

const buildApp = (enabled: boolean, writesEnabled = false) => {
  const app = express();
  const downstream: string[] = [];
  app.use(extensionsIngress({ enabled, writesEnabled, canonicalOrigin: ORIGIN }));
  app.use((req, res, next) => {
    downstream.push(req.originalUrl);
    next();
  });
  app.get('/api/servers/:id/extensions', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.get('/api/servers/:id/extensions/operations/:operationId', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.get('/api/servers/:id/extensions-x', (_req, res) => {
    res.status(200).json({ neighbor: true });
  });
  app.post('/api/servers/:id/extensions', (_req, res) => {
    res.status(200).json({ posted: true });
  });
  app.post('/api/servers/:id/extensions/operations', (req, res) => {
    res.status(202).json({ posted: true, body: req.body });
  });
  return { app, downstream };
};

const expectBodyless404 = (response: request.Response): void => {
  expect(response.status).toBe(404);
  expect(response.headers['cache-control']).toBe('no-store, private');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.text ?? '').toBe('');
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
};

describe('extensions pre-parser ingress', () => {
  it('off is uniform bodyless no-store 404 over methods, aliases, encoding, separators, HEAD and preflight', async () => {
    const { app, downstream } = buildApp(false);
    const paths = [
      `/api/servers/${SERVER_ID}/extensions`,
      `/api/servers/${SERVER_ID}/extensions/operations/${OPERATION_ID}`,
      '/api/servers/abc/extensions',
      '/API/servers/abc/Extensions',
      '/api/servers//abc//extensions/',
      '/api/servers/abc/extensions%2Foperations/x',
      '/api/servers/abc/extensions/../extensions',
      '/api/servers/abc/extensions?x=1',
      '/api/servers/abc/extensions/',
    ];
    for (const path of paths) {
      expectBodyless404(await request(app).get(path).set('Origin', ORIGIN));
      expectBodyless404(await request(app).post(path).send('{bad'));
      expectBodyless404(await request(app).delete(path));
      expectBodyless404(await request(app).head(path));
      expectBodyless404(
        await request(app)
          .options(path)
          .set('Origin', ORIGIN)
          .set('Access-Control-Request-Method', 'GET')
          .set('Access-Control-Request-Headers', 'X-Request-Id'),
      );
    }
    expect(downstream).toEqual([]);
  });

  it('on admits only exact canonical GET/OPTIONS and leaves neighbors flowing', async () => {
    const { app, downstream } = buildApp(true);
    const exact = `/api/servers/${SERVER_ID}/extensions`;
    const operation = `${exact}/operations/${OPERATION_ID}`;
    const get = await request(app).get(exact).set('Origin', ORIGIN);
    expect(get.status).toBe(200);
    expect(get.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(get.headers['access-control-allow-credentials']).toBe('true');
    expect(get.headers['access-control-expose-headers']).toContain('Retry-After');
    expect((await request(app).get(operation)).status).toBe(200);
    expect((await request(app).get(`/api/servers/${SERVER_ID}/extensions-x`)).body).toEqual({
      neighbor: true,
    });
    expect(downstream).toEqual([exact, operation, `/api/servers/${SERVER_ID}/extensions-x`]);
  });

  it('on rejects aliases, HEAD, POST, query, body framing, duplicate headers and foreign origin', async () => {
    const { app, downstream } = buildApp(true);
    const exact = `/api/servers/${SERVER_ID}/extensions`;
    expectBodyless404(await request(app).get('/API/servers/abc/Extensions'));
    expectBodyless404(await request(app).get(`${exact}/`));
    expectBodyless404(await request(app).head(exact));
    expectBodyless404(await request(app).post(exact).send({ action: 'install' }));
    const query = await request(app).get(`${exact}?x=1`);
    expect(query.status).toBe(400);
    expect(query.body).toMatchObject({ statusCode: 400, error: 'ValidationError' });
    expect(query.headers['cache-control']).toBe('no-store, private');
    const body = await request(app).get(exact).set('Content-Length', '2');
    expect(body.status).toBe(400);
    const foreign = await request(app).get(exact).set('Origin', 'https://evil.example');
    expect(foreign.status).toBe(403);
    expect(foreign.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN' });
    const nullOrigin = await request(app).get(exact).set('Origin', 'null');
    expect(nullOrigin.status).toBe(403);
    expect(downstream).toEqual([]);
  });

  it('rejects duplicate sensitive headers on the raw request', async () => {
    const { app, downstream } = buildApp(true);
    const exact = `/api/servers/${SERVER_ID}/extensions`;
    const server = await new Promise<http.Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: address.port,
            path: exact,
            method: 'GET',
            headers: { Origin: [ORIGIN, ORIGIN] },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(downstream).toEqual([]);
  });

  it('handles exact preflight and rejects disallowed methods/headers/origin', async () => {
    const { app } = buildApp(true, false);
    const exact = `/api/servers/${SERVER_ID}/extensions`;
    const ok = await request(app)
      .options(exact)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'X-Request-Id');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-methods']).toBe('GET');
    expect(ok.headers['access-control-allow-headers']).toBe('X-Request-Id');
    expectBodyless404(
      await request(app)
        .options(exact)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'POST'),
    );
    expectBodyless404(
      await request(app)
        .options(exact)
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'GET'),
    );
    expectBodyless404(
      await request(app)
        .options(exact)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'If-Match'),
    );
    const writes = buildApp(true, true);
    const postPreflight = await request(writes.app)
      .options(exact)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type, If-Match, Idempotency-Key');
    expect(postPreflight.status).toBe(204);
    expect(postPreflight.headers['access-control-allow-methods']).toBe('GET, POST');
  });

  it('gates the operations collection POST path on the write flag and strict framing', async () => {
    const collection = `/api/servers/${SERVER_ID}/extensions/operations`;
    const off = buildApp(true, false);
    expectBodyless404(
      await request(off.app)
        .post(collection)
        .set('Content-Type', 'application/json')
        .set('Idempotency-Key', OPERATION_ID)
        .set('If-Match', `"${'a'.repeat(64)}"`)
        .send({ action: 'enable', packageId: OPERATION_ID, confirm: true }),
    );
    expect(off.downstream).toEqual([]);
    expectBodyless404(await request(off.app).get(collection));
    expectBodyless404(
      await request(off.app)
        .options(collection)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'POST'),
    );

    const on = buildApp(true, true);
    const body = { action: 'enable', packageId: OPERATION_ID, confirm: true };
    const ok = await request(on.app)
      .post(collection)
      .set('Content-Type', 'application/json')
      .set('Idempotency-Key', OPERATION_ID)
      .set('If-Match', `"${'a'.repeat(64)}"`)
      .send(body);
    expect(ok.status).toBe(202);
    expect(ok.body).toEqual({ posted: true, body });
    expect(on.downstream).toEqual([collection]);
    const preflight = await request(on.app)
      .options(collection)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type, If-Match, Idempotency-Key');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, POST');
    expectBodyless404(await request(on.app).get(collection));
    expectBodyless404(await request(on.app).post(`${collection}/${OPERATION_ID}`).send(body));

    const rejects = buildApp(true, true);
    expect(
      (
        await request(rejects.app)
          .post(`${collection}?x=1`)
          .set('Content-Type', 'application/json')
          .send(JSON.stringify(body))
      ).status,
    ).toBe(400);
    expect(
      (
        await request(rejects.app)
          .post(collection)
          .set('Content-Encoding', 'gzip')
          .set('Content-Type', 'application/json')
          .send(JSON.stringify(body))
      ).status,
    ).toBe(400);
    expect(
      (
        await request(rejects.app)
          .post(collection)
          .set('Content-Type', 'text/plain')
          .send(JSON.stringify(body))
      ).status,
    ).toBe(400);
    expect(
      (
        await request(rejects.app)
          .post(collection)
          .set('Content-Type', 'application/json')
          .set('Origin', 'https://evil.example')
          .send(JSON.stringify(body))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(rejects.app)
          .post(collection)
          .set('Content-Type', 'application/json')
          .send('{"action":"enable","action":"disable"}')
      ).status,
    ).toBe(400);
    expect(
      (
        await request(rejects.app)
          .post(collection)
          .set('Content-Type', 'application/json')
          .send(JSON.stringify({ padding: 'x'.repeat(2200) }))
      ).status,
    ).toBe(400);
    const duplicateRaw = await new Promise<http.Server>((resolve) => {
      const listener = rejects.app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
      const address = duplicateRaw.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const status = await new Promise<number>((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(body));
        const req = http.request(
          {
            host: '127.0.0.1',
            port: address.port,
            path: collection,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': payload.length,
              'Idempotency-Key': [OPERATION_ID, OPERATION_ID],
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
      expect(status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => duplicateRaw.close(() => resolve()));
    }
    expect(rejects.downstream).toEqual([]);
  });

  it('bypasses shared CORS only for the protected subtree', () => {
    const delegate = extensionsCorsDelegate({ origin: ORIGIN });
    const protectedResult = { value: null as unknown };
    delegate(
      { originalUrl: `/api/servers/${SERVER_ID}/extensions`, url: '' } as never,
      (_error, options) => {
        protectedResult.value = options;
      },
    );
    expect(protectedResult.value).toEqual({ origin: false });
    const otherResult = { value: null as unknown };
    delegate({ originalUrl: '/api/servers/x/other', url: '' } as never, (_error, options) => {
      otherResult.value = options;
    });
    expect(otherResult.value).toEqual({ origin: ORIGIN });
  });
});
