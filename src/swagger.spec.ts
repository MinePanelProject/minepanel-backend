import { Controller, Get, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PANEL_VERSION_FALLBACK } from './common/panel-version';
import { resolveSwaggerEnabled, setupSwagger } from './swagger';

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
