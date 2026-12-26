/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions */
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PANEL_VERSION_FALLBACK } from './common/panel-version';
import {
  filterDocumentForFilesystem,
  filterDocumentForMinecraftAccountLinking,
  filterDocumentForPlayerManagement,
  resolveSwaggerEnabled,
  setupSwagger,
} from './swagger';

interface SwaggerConfigValues {
  swaggerEnabled?: string;
  nodeEnv?: string;
  panelVersion?: string;
}

interface ProbeResponse {
  ok: boolean;
}

@Controller('probe')
class ProbeController {
  @Get()
  ping(): ProbeResponse {
    return { ok: true };
  }
}

const makeConfig = (values: SwaggerConfigValues): ConfigService => {
  const config = {
    get: (key: string): string | undefined => {
      if (key === 'SWAGGER_ENABLED') return values.swaggerEnabled;
      if (key === 'NODE_ENV') return values.nodeEnv;
      if (key === 'PANEL_VERSION') return values.panelVersion;
      if (key === 'PANEL_NAME') return 'MinePanel';
      if (key === 'PANEL_DESCRIPTION') return 'MinePanel test API';
      return undefined;
    },
  };
  // SAFETY: test double implements only the ConfigService.get contract consumed by setupSwagger.
  return config as never;
};

const buildApp = async (values: SwaggerConfigValues): Promise<INestApplication> => {
  const moduleRef = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
  const app = moduleRef.createNestApplication();
  setupSwagger(app, makeConfig(values));
  await app.init();
  return app;
};

describe('Swagger gating', () => {
  it('defaults to on outside production and off in production', () => {
    expect(resolveSwaggerEnabled(undefined, 'production')).toBe(false);
    expect(resolveSwaggerEnabled(undefined, 'development')).toBe(true);
    expect(resolveSwaggerEnabled(undefined, 'test')).toBe(true);
    expect(resolveSwaggerEnabled(undefined, undefined)).toBe(true);
  });

  it('honours explicit true/false overrides in every environment', () => {
    expect(resolveSwaggerEnabled('true', 'production')).toBe(true);
    expect(resolveSwaggerEnabled('false', 'production')).toBe(false);
    expect(resolveSwaggerEnabled('false', 'development')).toBe(false);
    expect(resolveSwaggerEnabled('true', 'test')).toBe(true);
    expect(resolveSwaggerEnabled('', 'production')).toBe(false);
    expect(resolveSwaggerEnabled('', 'development')).toBe(true);
  });

  it('returns 404 for docs and docs-json when disabled in production', async () => {
    const app = await buildApp({ nodeEnv: 'production' });
    try {
      await request(app.getHttpServer()).get('/docs').expect(404);
      await request(app.getHttpServer()).get('/docs-json').expect(404);
    } finally {
      await app.close();
    }
  });

  it('returns 404 when explicitly disabled outside production', async () => {
    const app = await buildApp({ nodeEnv: 'development', swaggerEnabled: 'false' });
    try {
      await request(app.getHttpServer()).get('/docs').expect(404);
      await request(app.getHttpServer()).get('/docs-json').expect(404);
    } finally {
      await app.close();
    }
  });

  it('serves the UI and JSON spec with package version when explicitly enabled', async () => {
    const app = await buildApp({ nodeEnv: 'production', swaggerEnabled: 'true' });
    try {
      await request(app.getHttpServer()).get('/docs').expect(200);
      const spec = await request(app.getHttpServer()).get('/docs-json').expect(200);
      expect(spec.body.info.version).toBe(PANEL_VERSION_FALLBACK);
      expect(spec.body.info.version).toMatch(/^\d+\.\d+\.\d+/u);
    } finally {
      await app.close();
    }
  });

  it('uses a PANEL_VERSION override in the Swagger spec', async () => {
    const app = await buildApp({
      nodeEnv: 'test',
      panelVersion: '9.8.7',
    });
    try {
      const spec = await request(app.getHttpServer()).get('/docs-json').expect(200);
      expect(spec.body.info.version).toBe('9.8.7');
    } finally {
      await app.close();
    }
  });
});

const makeDoc = () => ({
  paths: {
    '/api/servers/{id}/files/content': { put: {}, get: {}, delete: {} },
    '/api/servers/{id}/files/entries': { get: {} },
    '/api/servers/{id}/files/entry': { get: {}, delete: {} },
    '/api/servers/{id}/files/operations/{op}': { get: {} },
    '/health': { get: {} },
  },
});

describe('filterDocumentForMinecraftAccountLinking', () => {
  const makeMinecraftDoc = () => ({
    paths: {
      '/api/me/minecraft-account': { get: {} },
      '/api/me/minecraft-account/unlink': { post: {} },
      '/api/me/minecraft-account/step-up/google/challenge': { post: {} },
      '/api/me/minecraft-account/start': { post: {} },
      '/api/me/minecraft-account/callback': { get: {} },
      '/api/me/minecraft-account/preview': { post: {} },
      '/api/me/minecraft-account/confirm': { post: {} },
      '/api/me': { get: {} },
      '/api/info': { get: {} },
    },
  });

  it('removes every minecraft route when master is off', () => {
    const doc = makeMinecraftDoc();
    filterDocumentForMinecraftAccountLinking(doc, { enabled: false, providerEnabled: false });
    expect(Object.keys(doc.paths).filter((path) => path.includes('/me/minecraft-account'))).toEqual(
      [],
    );
    expect(doc.paths['/api/me']).toBeDefined();
    expect(doc.paths['/api/info']).toBeDefined();
  });

  it('keeps local routes and removes provider routes while provider is off', () => {
    const doc = makeMinecraftDoc();
    filterDocumentForMinecraftAccountLinking(doc, { enabled: true, providerEnabled: false });
    expect(Object.keys(doc.paths).sort()).toEqual(
      [
        '/api/info',
        '/api/me',
        '/api/me/minecraft-account',
        '/api/me/minecraft-account/step-up/google/challenge',
        '/api/me/minecraft-account/unlink',
      ].sort(),
    );
  });
});

describe('filterDocumentForFilesystem', () => {
  it('omits every files route when writes are off', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: false, fileManagerEnabled: false });
    expect(Object.keys(doc.paths).filter((p) => p.includes('/files'))).toEqual([]);
    expect(doc.paths['/health']).toBeDefined();
  });

  it('keeps item-7 create and operations but removes manager routes when manager is off', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: true, fileManagerEnabled: false });
    expect(
      Object.keys(doc.paths)
        .filter((p) => p.includes('/files'))
        .sort(),
    ).toEqual(['/api/servers/{id}/files/content', '/api/servers/{id}/files/operations/{op}']);
    expect(Object.keys(doc.paths['/api/servers/{id}/files/content'] ?? {})).toEqual(['put']);
    expect(
      (doc.paths['/api/servers/{id}/files/operations/{op}'] as Record<string, unknown>)['get'],
    ).toBeDefined();
  });

  it('documents all manager routes when manager is on', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: true, fileManagerEnabled: true });
    expect(
      (doc.paths['/api/servers/{id}/files/entries'] as Record<string, unknown>)['get'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/entry'] as Record<string, unknown>)['get'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/entry'] as Record<string, unknown>)['delete'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/content'] as Record<string, unknown>)['put'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/content'] as Record<string, unknown>)['get'],
    ).toBeDefined();
  });
});

const makePlayerManagementDoc = () => ({
  paths: {
    '/api/servers/{id}/player-management/online': { get: {}, post: {}, delete: {} },
    '/api/servers/{id}/player-management/whitelist': { get: {}, put: {} },
    '/api/servers/{id}/player-management/status': { get: {} },
    '/api/servers/{id}/player-management/online/extra': { get: {} },
    '/api/servers/{id}/player-management-x': { get: {} },
    '/api/info': { get: {} },
  },
});

describe('filterDocumentForPlayerManagement', () => {
  it('omits the whole dedicated path family when disabled and keeps neighbors', () => {
    const doc = makePlayerManagementDoc();
    filterDocumentForPlayerManagement(doc, false);
    const paths = Object.keys(doc.paths);
    expect(paths.filter((path) => path.includes('/player-management/'))).toEqual([]);
    expect(paths).toEqual(['/api/servers/{id}/player-management-x', '/api/info']);
  });

  it('keeps only the two GET paths when enabled and removes other methods/paths', () => {
    const doc = makePlayerManagementDoc();
    filterDocumentForPlayerManagement(doc, true);
    const paths = Object.keys(doc.paths);
    expect(paths).toContain('/api/servers/{id}/player-management/online');
    expect(paths).toContain('/api/servers/{id}/player-management/whitelist');
    expect(paths).toContain('/api/servers/{id}/player-management-x');
    expect(paths).toContain('/api/info');
    expect(paths).not.toContain('/api/servers/{id}/player-management/status');
    expect(paths).not.toContain('/api/servers/{id}/player-management/online/extra');
    const online = doc.paths['/api/servers/{id}/player-management/online'];
    const whitelist = doc.paths['/api/servers/{id}/player-management/whitelist'];
    expect(online).toEqual({ get: {} });
    expect(whitelist).toEqual({ get: {} });
  });
});
