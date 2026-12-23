import path from 'node:path';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { EXPOSED_HEADERS, getCanonicalCorsOrigin } from './common/cors-origin';
import { CustomLogger } from './common/custom-logger';
import { DbExceptionFilter } from './common/filters/db-exception.filter';
import { requestIdMiddleware } from './common/request-id.middleware';
import { validateProductionEnv } from './config/env-schema';
import { parseConsoleFlag } from './console/console-config';
import { runProductionMigrations } from './db/migrate';
import { applyRuntimeGrants, parseRoleFromUrl } from './db/roles';
import { fileWritesIngress } from './filesystem/file-writes.ingress';
import { readFilesystemConfig } from './filesystem/filesystem-config';
import { SocketIoAdapter } from './gateway/socket-io.adapter';
import { SocketReservationService } from './gateway/socket-reservation.service';
import { readNotificationsConfig } from './notifications/notification-config';
import { notificationsIngress } from './notifications/notifications.ingress';
import { playerTelemetryIngress } from './player-telemetry/player-telemetry-ingress';
import { parseSchedulerFlag } from './scheduler/scheduler.config';
import { schedulerIngress } from './scheduler/scheduler.ingress';
import { setupSwagger } from './swagger';

const isTrimmedNonEmptyString = (value: string | undefined): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();

type HttpAdapterInstance = {
  set: (setting: string, value: string | number | boolean) => void;
};

function runProductionPreflight(configService: ConfigService): void {
  validateProductionEnv(configService);
}

async function bootstrap() {
  const logger = new CustomLogger();
  const configService = new ConfigService();

  const consoleFlag = parseConsoleFlag(configService.get<string>('SERVER_CONSOLE_ENABLED'));
  if (consoleFlag.invalid) {
    Logger.warn(
      'SERVER_CONSOLE_ENABLED must be exactly "true" or "false"; console commands disabled',
      'Bootstrap',
    );
  }

  const streamFlag = parseConsoleFlag(configService.get<string>('SERVER_CONSOLE_STREAM_ENABLED'));
  if (streamFlag.invalid) {
    Logger.warn(
      'SERVER_CONSOLE_STREAM_ENABLED must be exactly "true" or "false"; console streaming disabled',
      'Bootstrap',
    );
  }

  const notificationsFlags = readNotificationsConfig(configService);
  if (notificationsFlags.invalidFlag) {
    Logger.warn(
      'SERVER_NOTIFICATIONS_ENABLED must be exactly "true" or "false"; notifications disabled',
      'Bootstrap',
    );
  }
  const filesystemFlags = readFilesystemConfig(configService);
  if (filesystemFlags.writesInvalidFlag) {
    Logger.warn(
      'SERVER_FILESYSTEM_WRITES_ENABLED must be exactly "true" or "false"; writes disabled',
      'Bootstrap',
    );
  }
  if (filesystemFlags.fileManagerInvalidFlag) {
    Logger.warn(
      'SERVER_FILE_MANAGER_ENABLED must be exactly "true" or "false"; file manager disabled',
      'Bootstrap',
    );
  }
  if (
    configService.get<string>('SERVER_FILESYSTEM_WRITES_ENABLED') === 'true' &&
    !filesystemFlags.enabled
  ) {
    Logger.warn(
      'SERVER_FILESYSTEM_WRITES_ENABLED requires SERVER_FILESYSTEM_ENABLED=true; writes disabled',
      'Bootstrap',
    );
  }
  if (
    configService.get<string>('SERVER_FILE_MANAGER_ENABLED') === 'true' &&
    !filesystemFlags.writesEnabled
  ) {
    Logger.warn(
      'SERVER_FILE_MANAGER_ENABLED requires effective filesystem writes; file manager disabled',
      'Bootstrap',
    );
  }

  if (process.env.NODE_ENV === 'production') {
    runProductionPreflight(configService);
    const migrationDatabaseUrl = configService.get<string>('MIGRATION_DATABASE_URL');
    if (isTrimmedNonEmptyString(migrationDatabaseUrl)) {
      await runProductionMigrations(migrationDatabaseUrl, path.resolve(process.cwd(), 'drizzle'));
      const runtimeDatabaseUrl = configService.get<string>('DATABASE_URL');
      if (isTrimmedNonEmptyString(runtimeDatabaseUrl)) {
        const migratorRole = parseRoleFromUrl(migrationDatabaseUrl).role;
        const runtimeRole = parseRoleFromUrl(runtimeDatabaseUrl).role;
        if (runtimeRole !== migratorRole) {
          await applyRuntimeGrants(migrationDatabaseUrl, { appRole: runtimeRole });
        }
      }
    } else {
      Logger.log('Database migrations delegated to the migrate service', 'Bootstrap');
    }
  }

  const app = await NestFactory.create(AppModule, { logger });

  // the only inbound path is the Caddy reverse proxy on the app network:
  // honor X-Forwarded-* from it so protocol/host detection (CSRF same-origin
  // check) and per-client throttling see the real client
  // SAFETY: Nest's HTTP adapter producer exposes Express's set(setting, value) contract;
  // bootstrap consumes that exact method to configure trust proxy.
  const httpAdapter = app.getHttpAdapter().getInstance() as HttpAdapterInstance;
  httpAdapter.set('trust proxy', 1);

  // Installed before Nest initializes its body parser; feature-off ingress must
  // not parse bodies, authenticate, or touch telemetry storage.
  app.use(playerTelemetryIngress());
  app.use(
    schedulerIngress(
      parseSchedulerFlag(configService.get<string>('SERVER_SCHEDULER_ENABLED')).enabled,
    ),
  );
  const filesystemConfig = readFilesystemConfig(configService);
  app.use(notificationsIngress(readNotificationsConfig(configService).enabled));
  app.use(
    fileWritesIngress({
      writesEnabled: filesystemConfig.writesEnabled,
      fileManagerEnabled: filesystemConfig.fileManagerEnabled,
    }),
  );
  app.use(helmet());

  app.use(cookieParser());
  app.use(requestIdMiddleware);

  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );

  app.useGlobalFilters(new DbExceptionFilter());

  app.enableShutdownHooks();

  const canonicalOrigin = getCanonicalCorsOrigin(configService);

  app.enableCors({
    origin: canonicalOrigin,
    credentials: true,
    exposedHeaders: [...EXPOSED_HEADERS, 'ETag'],
    allowedHeaders: filesystemConfig.fileManagerEnabled
      ? [
          'Content-Type',
          'Authorization',
          'If-None-Match',
          'If-Match',
          'Idempotency-Key',
          'X-MinePanel-File-Name',
          'X-Request-Id',
          'X-Forwarded-For',
        ]
      : [
          'Content-Type',
          'Authorization',
          'If-None-Match',
          'Idempotency-Key',
          'X-MinePanel-File-Name',
          'X-Request-Id',
          'X-Forwarded-For',
        ],
    methods: filesystemConfig.fileManagerEnabled
      ? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
      : ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'OPTIONS'],
  });

  app.useWebSocketAdapter(
    new SocketIoAdapter(app.get(SocketReservationService), configService, app.getHttpServer()),
  );

  app.setGlobalPrefix('api', { exclude: ['/health'] });

  const port = configService.get<number>('PORT', 3000);

  setupSwagger(app, configService);

  await app.listen(port);
}

async function main(): Promise<void> {
  try {
    await bootstrap();
  } catch {
    Logger.error('Bootstrap failed', 'Bootstrap');
    process.exit(1);
  }
}

void main();
