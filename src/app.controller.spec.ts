import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { DRIZZLE } from 'src/db/db.module';
import { AppController } from './app.controller';
import { PANEL_VERSION_FALLBACK } from './common/panel-version';
import { DockerService } from './docker/docker.service';

describe('AppController', () => {
  let controller: AppController;
  let getConfig: jest.Mock;
  let pingDocker: jest.Mock;
  let executeDb: jest.Mock;

  beforeEach(async () => {
    getConfig = jest.fn();
    pingDocker = jest.fn();
    executeDb = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        { provide: ConfigService, useValue: { get: getConfig } },
        { provide: DockerService, useValue: { ping: pingDocker } },
        { provide: DRIZZLE, useValue: { execute: executeDb } },
      ],
    }).compile();

    controller = module.get<AppController>(AppController);
  });

  it('returns the exact protocol-1 panel info with a no-store header', () => {
    getConfig.mockImplementation((key: string, defaultValue?: string) => {
      if (key === 'PANEL_NAME') return 'MinePanel';
      if (key === 'PANEL_VERSION') return '1.0.0';
      if (key === 'GOOGLE_CLIENT_ID') return 'google-client-id.apps.googleusercontent.com';
      return defaultValue;
    });
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { setHeader: jest.fn() };

    expect(controller.getInfo(res)).toEqual({
      name: 'MinePanel',
      version: '1.0.0',
      api: { protocolVersion: 1 },
      capabilities: {
        auth: {
          partitionedCookies: true,
          pkceAuthorizationCode: false,
          googleOAuth: true,
        },
        realtime: {
          websocketTicket: false,
          consoleStream: false,
        },
        servers: {
          requestableDiscovery: true,
          consoleCommands: false,
          backups: false,
          backupDownload: false,
          backupRestore: false,
          playerTelemetry: false,
          playerStatsHistory: false,
          playerManagement: false,
          playerManagementWrites: false,
          scheduler: false,
          filesystemWrites: false,
          fileManager: false,
          schedulerBackup: false,
          notifications: { inApp: false, email: false, webhook: false },
        },
      },
    });
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('advertises player telemetry only when the boot flag is true', () => {
    getConfig.mockImplementation((key: string, defaultValue?: string) => {
      if (key === 'SERVER_PLAYER_TELEMETRY_ENABLED') return 'true';
      if (key === 'SERVER_SCHEDULER_ENABLED') return 'true';
      return defaultValue;
    });
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { setHeader: jest.fn() };
    expect(controller.getInfo(res).capabilities.servers.playerTelemetry).toBe(true);
    expect(controller.getInfo(res).capabilities.servers.playerStatsHistory).toBe(true);
    expect(controller.getInfo(res).capabilities.servers.scheduler).toBe(true);
  });

  it('falls back to display defaults when panel name and version are unset', () => {
    getConfig.mockImplementation((_key: string, defaultValue?: string) => defaultValue);
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { setHeader: jest.fn() };

    const info = controller.getInfo(res);

    expect(info.name).toBe('MinePanel');
    expect(info.version).toBe(PANEL_VERSION_FALLBACK);
    expect(info.capabilities.auth.googleOAuth).toBe(false);
    expect(info.api.protocolVersion).toBe(1);
  });

  it('advertises minecraft account linking identity only when master is on and proof stays false in Gate A', async () => {
    const getConfig = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'PANEL_NAME') return 'MinePanel';
      if (key === 'PANEL_VERSION') return '1.0.0';
      if (key === 'MINECRAFT_ACCOUNT_LINKING_ENABLED') return 'true';
      if (key === 'MINECRAFT_ACCOUNT_LINKING_PROVIDER_ENABLED') return 'true';
      return defaultValue;
    });
    const module = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        { provide: ConfigService, useValue: { get: getConfig } },
        { provide: DockerService, useValue: { ping: jest.fn() } },
        { provide: DRIZZLE, useValue: { execute: jest.fn() } },
      ],
    }).compile();
    const controllerWithLinking = module.get<AppController>(AppController);
    const res = { setHeader: jest.fn() };
    const info = controllerWithLinking.getInfo(res);
    expect(info.capabilities.identity).toEqual({
      minecraftAccountLinking: { version: 1, manage: true, microsoftProof: false },
    });
    getConfig.mockImplementation((key: string, defaultValue?: string) =>
      key === 'MINECRAFT_ACCOUNT_LINKING_ENABLED' ? 'false' : defaultValue,
    );
    const offController = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        { provide: ConfigService, useValue: { get: getConfig } },
        { provide: DockerService, useValue: { ping: jest.fn() } },
        { provide: DRIZZLE, useValue: { execute: jest.fn() } },
      ],
    }).compile();
    const offInfo = offController.get<AppController>(AppController).getInfo(res);
    expect(offInfo.capabilities).not.toHaveProperty('identity');
  });

  it('reports ok for a healthy database and docker daemon', async () => {
    getConfig.mockReturnValue('1.0');
    executeDb.mockResolvedValue(undefined);
    pingDocker.mockResolvedValue(true);
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { status: jest.fn().mockReturnThis() };

    await expect(controller.getHealth(res)).resolves.toEqual({
      status: 'ok',
      db: 'ok',
      docker: 'ok',
      version: '1.0',
    });
    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
  });

  it('reports degraded when the database query fails', async () => {
    getConfig.mockReturnValue('1.0');
    executeDb.mockRejectedValue(new Error('db down'));
    pingDocker.mockResolvedValue(true);
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { status: jest.fn().mockReturnThis() };

    await expect(controller.getHealth(res)).resolves.toEqual({
      status: 'degraded',
      db: 'error',
      docker: 'ok',
      version: '1.0',
    });
    expect(res.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });

  it('reports degraded when the docker ping fails', async () => {
    getConfig.mockReturnValue('1.0');
    executeDb.mockResolvedValue(undefined);
    pingDocker.mockResolvedValue(false);
    // SAFETY: The fixture is constructed from the concrete framework contract exercised by this test.
    const res = { status: jest.fn().mockReturnThis() };

    await expect(controller.getHealth(res)).resolves.toEqual({
      status: 'degraded',
      db: 'ok',
      docker: 'error',
      version: '1.0',
    });
    expect(res.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });
  it('reports scheduler and schedulerBackup capabilities true when flags enabled', () => {
    getConfig.mockImplementation((key: string, defaultValue?: string) => {
      if (key === 'PANEL_NAME') return 'MinePanel';
      if (key === 'PANEL_VERSION') return '1.0.0';
      if (key === 'SERVER_SCHEDULER_ENABLED') return 'true';
      if (key === 'SERVER_SCHEDULER_BACKUP_ENABLED') return 'true';
      if (key === 'SERVER_FILESYSTEM_ENABLED') return 'true';
      return defaultValue;
    });
    const res = { setHeader: jest.fn() };
    const info = controller.getInfo(res);
    expect(info.capabilities.servers.scheduler).toBe(true);
    expect(info.capabilities.servers.schedulerBackup).toBe(true);
  });

  it('advertises notifications webhook only when the static config is locally effective', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-webhook-'));
    try {
      const secretFile = path.join(dir, 'secret');
      fs.writeFileSync(secretFile, 'capability-secret-0123456789abcdef-0123456789\n', {
        mode: 0o600,
      });
      fs.chmodSync(secretFile, 0o600);
      const bindingsFile = path.join(dir, 'bindings.json');
      fs.writeFileSync(
        bindingsFile,
        JSON.stringify([
          {
            id: 'b1',
            userId: '11111111-1111-4111-8111-111111111111',
            url: 'https://hooks.example.com/minepanel',
            allowedIps: '8.8.8.8/32',
            secretFile,
            keyId: 'key-1',
          },
        ]),
        { mode: 0o600 },
      );
      fs.chmodSync(bindingsFile, 0o600);
      const values = new Map<string, string>([
        ['PANEL_NAME', 'MinePanel'],
        ['PANEL_VERSION', '1.0.0'],
        ['SERVER_NOTIFICATIONS_ENABLED', 'true'],
        ['SERVER_NOTIFICATIONS_WEBHOOK_ENABLED', 'true'],
        ['NOTIFICATIONS_WEBHOOK_BINDINGS_FILE', bindingsFile],
        ['NOTIFICATIONS_WEBHOOK_CONFIG_REVISION', 'w1'],
      ]);
      getConfig.mockImplementation(
        (key: string, defaultValue?: string) => values.get(key) ?? defaultValue,
      );
      const res = { setHeader: jest.fn() };
      expect(controller.getInfo(res).capabilities.servers.notifications).toEqual({
        inApp: true,
        email: false,
        webhook: true,
      });
      values.set('SERVER_NOTIFICATIONS_WEBHOOK_ENABLED', 'false');
      expect(controller.getInfo(res).capabilities.servers.notifications.webhook).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves playerManagement once at boot and always reports writes false', async () => {
    const configGet = jest.fn((key: string, defaultValue?: string) => {
      if (key === 'PANEL_NAME') return 'MinePanel';
      if (key === 'PANEL_VERSION') return '1.0.0';
      if (key === 'SERVER_PLAYER_MANAGEMENT_ENABLED') return 'true';
      if (key === 'SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED') return 'true';
      return defaultValue;
    });
    const bootModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: DockerService, useValue: { ping: pingDocker } },
        { provide: DRIZZLE, useValue: { execute: executeDb } },
      ],
    }).compile();
    const bootController = bootModule.get<AppController>(AppController);
    const res = { setHeader: jest.fn() };
    const first = bootController.getInfo(res);
    expect(first.capabilities.servers.playerManagement).toBe(true);
    expect(first.capabilities.servers.playerManagementWrites).toBe(false);

    configGet.mockImplementation((key: string, defaultValue?: string) =>
      key === 'SERVER_PLAYER_MANAGEMENT_ENABLED' ? 'false' : defaultValue,
    );
    const second = bootController.getInfo(res);
    expect(second.capabilities.servers.playerManagement).toBe(true);
    expect(second.capabilities.servers.playerManagementWrites).toBe(false);
  });
});
