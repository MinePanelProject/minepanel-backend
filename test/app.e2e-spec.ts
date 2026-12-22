type TestValue = string | number | boolean | bigint | symbol | null | undefined | Date | object;

import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { DRIZZLE } from '../src/db/db.module';
import { DOCKERODE } from '../src/docker/docker.constants';
import { DockerService } from '../src/docker/docker.service';
import { assertSafeTestDatabase } from './test-database';

describe('AppController health (e2e)', () => {
  let app: INestApplication;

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
    const db = {
      execute: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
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
      imports: [AppModule],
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
      scheduler_backup_ambiguous_unresolved: 0,
      version: process.env.PANEL_VERSION,
    });
  });
});
