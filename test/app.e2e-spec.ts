/* eslint-disable anti-slop/require-safety-comment-for-type-assertion */
type TestValue = string | number | boolean | bigint | symbol | null | undefined | Date | object;

import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { DRIZZLE } from '../src/db/db.module';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import { TestOwnershipModule } from './fixtures/process-ownership';
import { assertSafeTestDatabase } from './test-database';

describe('AppController health (e2e)', () => {
  let app: INestApplication;
  let dbExecute: jest.Mock;

  beforeAll(async () => {
    assertSafeTestDatabase();
    const queryResult = () =>
      Object.assign(Promise.resolve<unknown[]>([]), {
        limit: jest.fn().mockResolvedValue([]),
      });
    const tx = {
      execute: jest.fn().mockResolvedValue([]),
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(queryResult),
          limit: jest.fn().mockResolvedValue([]),
        })),
      })),
    };
    dbExecute = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    const db = {
      execute: dbExecute,
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(queryResult),
          limit: jest.fn().mockResolvedValue([]),
        })),
      })),
      transaction: jest.fn(async (callback: (handle: typeof tx) => Promise<TestValue>) =>
        callback(tx),
      ),
    };
    const docker = { ping: jest.fn().mockResolvedValue(true) };
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, TestOwnershipModule],
    })
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .overrideProvider(DockerService)
      .useValue(docker)
      .overrideProvider(DOCKERODE)
      .useValue({})
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports the explicit healthy database and docker providers', async () => {
    await request(app.getHttpServer()).get('/health').expect(200).expect({
      status: 'ok',
      db: 'ok',
      docker: 'ok',
      version: process.env.PANEL_VERSION,
    });
    const executedSql = dbExecute.mock.calls
      .map((call) => JSON.stringify(call[0] ?? null))
      .join(' ');
    expect(executedSql).not.toMatch(
      /scheduler_runs|scheduler_control|scheduler_definitions|server_backups/iu,
    );
    const info = await request(app.getHttpServer()).get('/info').expect(200);
    const capabilities = (
      info.body as { capabilities: { servers: { scheduler: boolean; schedulerBackup: boolean } } }
    ).capabilities;
    expect(capabilities.servers.scheduler).toBe(false);
    expect(capabilities.servers.schedulerBackup).toBe(false);
    const afterSql = dbExecute.mock.calls.map((call) => JSON.stringify(call[0] ?? null)).join(' ');
    expect(afterSql).not.toMatch(/scheduler_runs|scheduler_control|scheduler_definitions/iu);
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    expect(
      Object.keys(document.paths).some(
        (path) =>
          path.toLowerCase().includes('scheduler') || path.toLowerCase().includes('schedule'),
      ),
    ).toBe(false);
  });
});
