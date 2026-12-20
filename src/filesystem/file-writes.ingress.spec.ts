import express from 'express';
import request from 'supertest';
import { fileWritesIngress } from './file-writes.ingress';

const appFor = (writesEnabled: boolean, fileManagerEnabled: boolean): express.Express => {
  const app = express();
  app.use(fileWritesIngress({ writesEnabled, fileManagerEnabled }));
  app.all('*path', (_req, res) => {
    res.json({ reached: true });
  });
  return app;
};

describe('filesystem writes ingress', () => {
  it('returns a uniform no-store 404 for the whole subtree when writes are off', async () => {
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
      expect(response.body).toEqual({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
    }
  });

  it('exposes only item-7 writes while the manager is off', async () => {
    const app = appFor(true, false);
    await request(app).put('/api/servers/abc/files/content').set('If-None-Match', '*').expect(200);
    await request(app).put('/api/servers/abc/files/content').expect(404);
    await request(app).put('/api/servers/abc/files/content').set('If-Match', '"v1"').expect(404);
    await request(app).get('/api/servers/abc/files/operations/op').expect(200);
    await request(app).get('/api/servers/abc/files/entries').expect(404);
    await request(app).delete('/api/servers/abc/files/content').expect(404);
  });

  it('allows manager routes only when both configured surfaces are effective', async () => {
    const app = appFor(true, true);
    await request(app).get('/api/servers/abc/files/entries').expect(200);
    await request(app).delete('/api/servers/abc/files/content').expect(200);
  });

  it('rejects duplicate and combined conditional headers', async () => {
    const app = appFor(true, true);
    await request(app)
      .put('/api/servers/abc/files/content')
      .set('If-None-Match', '*')
      .set('If-Match', '"v1"')
      .expect(400);
    await request(app)
      .put('/api/servers/abc/files/content')
      .set('If-None-Match', '*, *')
      .expect(400);
  });

  it('rejects method override headers before routing', async () => {
    const app = appFor(true, true);
    await request(app)
      .get('/api/servers/abc/files/entries')
      .set('X-HTTP-Method-Override', 'DELETE')
      .expect(400);
  });

  it('leaves unrelated routes untouched', async () => {
    const app = appFor(false, false);
    await request(app).get('/api/servers/abc').expect(200);
  });
});
