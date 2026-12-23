/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions */
import express from 'express';
import request from 'supertest';
import { fileWritesIngress } from './file-writes.ingress';

const appFor = (writesEnabled: boolean, fileManagerEnabled: boolean): express.Express => {
  const app = express();
  app.use(express.json());
  app.use(fileWritesIngress({ writesEnabled, fileManagerEnabled }));
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.put('/api/servers/:serverId/files/content', (req, res) => {
    if (req.headers['if-none-match'] === undefined) {
      res.status(428).json({ statusCode: 428, error: 'PreconditionRequired' });
      return;
    }
    res.status(201).json({ operationId: 'op-1', status: 'SUCCEEDED' });
  });
  app.get('/api/servers/:serverId/files/operations/:operationId', (_req, res) => {
    res.json({ operationId: 'op-1', status: 'SUCCEEDED' });
  });
  app.get('/api/servers/:serverId/files/entries', (_req, res) => res.json({ items: [] }));
  app.get('/api/servers/:serverId/files/entry', (_req, res) => res.json({ entry: {} }));
  app.get('/api/servers/:serverId/files/content', (_req, res) => res.json({ content: true }));
  app.delete('/api/servers/:serverId/files/entry', (_req, res) =>
    res.json({ operationId: 'op-1', status: 'SUCCEEDED' }),
  );
  app.all('*path', (_req, res) => {
    res.json({ reached: true });
  });
  return app;
};

describe('filesystem writes ingress', () => {
  it('returns a bodyless no-store 404 for the whole subtree when writes are off', async () => {
    const app = appFor(false, false);
    for (const path of [
      '/api/servers/abc/files/content',
      '/API/servers/abc/files/content',
      '/api/servers/abc/FILES/content',
      '/api/servers//abc//files//content',
      '/api/servers/abc/files/entries',
    ]) {
      const response = await request(app).get(path).expect(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).toBe('');
    }
  });

  it('exposes only item-7 routes while manager is off and preserves precondition handling', async () => {
    const app = appFor(true, false);
    await request(app).put('/api/servers/abc/files/content').expect(428);
    await request(app).put('/api/servers/abc/files/content').set('If-None-Match', '*').expect(201);
    const ifMatch = await request(app)
      .put('/api/servers/abc/files/content')
      .set('If-Match', '"v1"')
      .expect(404);
    expect(ifMatch.text).toBe('');
    await request(app).get('/api/servers/abc/files/operations/op').expect(200);
    const entries = await request(app).get('/api/servers/abc/files/entries').expect(404);
    expect(entries.text).toBe('');
    await request(app).delete('/api/servers/abc/files/content').expect(404);
    expect(entries.headers['cache-control']).toBe('no-store');
  });

  it('sets private no-store on enabled responses and passes OPTIONS preflight', async () => {
    const app = appFor(true, false);
    const enabled = await request(app)
      .put('/api/servers/abc/files/content')
      .set('If-None-Match', '*')
      .expect(201);
    expect(enabled.headers['cache-control']).toBe('no-store, private');
    await request(app)
      .options('/api/servers/abc/files/content')
      .set('Access-Control-Request-Method', 'PUT')
      .expect(204);
    await request(app)
      .options('/api/servers/abc/files/content')
      .set('Access-Control-Request-Method', 'DELETE')
      .expect(404);
    await request(app)
      .options('/api/servers/abc/files/operations/op')
      .set('Access-Control-Request-Method', 'GET')
      .expect(204);
  });

  it('rejects method override headers before routing with a bodyless 400', async () => {
    const app = appFor(true, true);
    const response = await request(app)
      .get('/api/servers/abc/files/entries')
      .set('X-HTTP-Method-Override', 'DELETE')
      .expect(400);
    expect(response.text).toBe('');
  });

  it('leaves unrelated routes untouched', async () => {
    const app = appFor(false, false);
    await request(app).get('/api/servers/abc').expect(200);
  });
  it('manager enabled exposes entries, entry, content, replace and delete while still refusing overrides', async () => {
    const app = appFor(true, true);
    await request(app).get('/api/servers/abc/files/entries').expect(200);
    await request(app).get('/api/servers/abc/files/entry').expect(200);
    await request(app).get('/api/servers/abc/files/content').expect(200);
    const replace = await request(app)
      .put('/api/servers/abc/files/content')
      .set('If-Match', '"v1.' + 'a'.repeat(64) + '"')
      .set('If-None-Match', '*');
    expect(replace.status).toBe(201);
    await request(app)
      .delete('/api/servers/abc/files/entry')
      .set('If-Match', '"v1.' + 'a'.repeat(64) + '"')
      .expect(200);
    const override = await request(app)
      .delete('/api/servers/abc/files/entry')
      .set('x-http-method-override', 'GET')
      .expect(400);
    expect(override.headers['cache-control']).toBe('no-store');
  });

  it('manager enabled allows only manager methods in preflight and rejects unknown methods', async () => {
    const app = appFor(true, true);
    await request(app)
      .options('/api/servers/abc/files/entries')
      .set('Access-Control-Request-Method', 'GET')
      .expect(204);
    await request(app)
      .options('/api/servers/abc/files/entry')
      .set('Access-Control-Request-Method', 'DELETE')
      .expect(204);
    const unknown = await request(app)
      .options('/api/servers/abc/files/entry')
      .set('Access-Control-Request-Method', 'PATCH');
    expect(unknown.status).toBe(404);
    expect(unknown.text).toBe('');
    const getOnEntry = await request(app).get('/api/servers/abc/files/entry/extra');
    expect(getOnEntry.status).toBe(404);
    expect(getOnEntry.text).toBe('');
  });

  it('manager off keeps entries, entry GET/content and DELETE uniformly bodyless no-store 404', async () => {
    const app = appFor(true, false);
    for (const pending of [
      request(app).get('/api/servers/abc/files/entries'),
      request(app).get('/api/servers/abc/files/entry'),
      request(app).get('/api/servers/abc/files/content'),
      request(app)
        .delete('/api/servers/abc/files/entry')
        .set('If-Match', '"v1.' + 'a'.repeat(64) + '"'),
      request(app)
        .options('/api/servers/abc/files/entries')
        .set('Access-Control-Request-Method', 'GET'),
    ]) {
      const response = await pending;
      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).toBe('');
    }
  });
  it('rejects DELETE body/query aliases and manager-off preflight if-match before auth', async () => {
    const enabled = appFor(true, true);
    const withQuery = await request(enabled).delete('/api/servers/abc/files/entry?x=1');
    expect(withQuery.status).toBe(400);
    expect(withQuery.text).toBe('');
    expect(withQuery.headers['cache-control']).toBe('no-store');
    const withBody = await request(enabled)
      .delete('/api/servers/abc/files/entry')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(withBody.status).toBe(400);
    expect(withBody.text).toBe('');
    const zero = await request(enabled)
      .delete('/api/servers/abc/files/entry')
      .set('Content-Length', '0');
    expect(zero.status).toBe(200);
    const managerOff = appFor(true, false);
    const preflight = await request(managerOff)
      .options('/api/servers/abc/files/content')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'if-match, idempotency-key');
    expect(preflight.status).toBe(404);
    expect(preflight.headers['cache-control']).toBe('no-store');
    expect(preflight.text).toBe('');
    const replace = await request(managerOff)
      .put('/api/servers/abc/files/content')
      .set('If-Match', '"v1.' + 'a'.repeat(64) + '"');
    expect(replace.status).toBe(404);
    expect(replace.text).toBe('');
  });
});
