import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AppController } from 'src/app.controller';
import { DRIZZLE } from 'src/db/db.module';
import { DockerService } from 'src/docker/docker.service';
import { filterDocumentForExtensions } from 'src/swagger';
import { EXTENSIONS_BOOT_SNAPSHOT } from './extensions.config';

const makeDoc = () => ({
  paths: {
    '/api/servers/{id}/extensions': { get: {}, post: {} },
    '/api/servers/{id}/extensions/operations': { post: {} },
    '/api/servers/{id}/extensions/operations/{operationId}': { get: {} },
    '/api/servers/{id}/extensions-x': { get: {} },
    '/api/info': { get: {} },
  },
});

describe('extensions capability and Swagger gating', () => {
  it('omits extension paths when master is off and keeps only GET when on', () => {
    const off = makeDoc();
    filterDocumentForExtensions(off, { enabled: false });
    expect(Object.keys(off.paths).filter((path) => /\/extensions(?:\/|$)/u.test(path))).toEqual([]);
    expect(off.paths['/api/servers/{id}/extensions-x']).toBeDefined();
    expect(off.paths['/api/info']).toBeDefined();

    const on = makeDoc();
    filterDocumentForExtensions(on, { enabled: true });
    expect(
      Object.keys(on.paths)
        .filter((path) => path.includes('/extensions'))
        .sort(),
    ).toEqual([
      '/api/servers/{id}/extensions',
      '/api/servers/{id}/extensions-x',
      '/api/servers/{id}/extensions/operations/{operationId}',
    ]);
    expect(Object.keys(on.paths['/api/servers/{id}/extensions'] ?? {})).toEqual(['get']);
    const writes = makeDoc();
    filterDocumentForExtensions(writes, { enabled: true, writesEnabled: true });
    expect(Object.keys(writes.paths['/api/servers/{id}/extensions'] ?? {})).toEqual(['get']);
    expect(Object.keys(writes.paths['/api/servers/{id}/extensions/operations'] ?? {})).toEqual([
      'post',
    ]);
    const writesOff = makeDoc();
    filterDocumentForExtensions(writesOff, { enabled: true, writesEnabled: false });
    expect(writesOff.paths['/api/servers/{id}/extensions/operations']).toBeUndefined();
  });

  it('advertises capabilities.servers.extensions only when master is on', async () => {
    const build = async (enabled: boolean, writes: boolean) => {
      const module = await Test.createTestingModule({
        controllers: [AppController],
        providers: [
          {
            provide: ConfigService,
            useValue: {
              get: (key: string, fallback?: string) =>
                key === 'PANEL_NAME' ? 'MinePanel' : key === 'PANEL_VERSION' ? '1.0.0' : fallback,
            },
          },
          { provide: DockerService, useValue: { ping: jest.fn() } },
          { provide: DRIZZLE, useValue: { execute: jest.fn() } },
          {
            provide: EXTENSIONS_BOOT_SNAPSHOT,
            useValue: {
              enabled,
              writesRequested: writes,
              // Gate A installs no write path, so the effective write flag is
              // always false even when the requested flag is true.
              writesEnabled: false,
              controlDir: null,
              warnings: [],
            },
          },
        ],
      }).compile();
      return module.get(AppController);
    };
    const res = { setHeader: jest.fn() };
    const off = (await build(false, true)).getInfo(res);
    expect(off.capabilities.servers).not.toHaveProperty('extensions');
    const on = (await build(true, false)).getInfo(res);
    expect(on.capabilities.servers.extensions).toEqual({
      version: 1,
      manage: true,
      writes: false,
    });
    const writes = (await build(true, true)).getInfo(res);
    expect(writes.capabilities.servers.extensions).toEqual({
      version: 1,
      manage: true,
      writes: false,
    });
  });
});
