import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { buildCorsOptions } from './common/cors-options';
import { getCanonicalCorsOrigin } from './common/cors-origin';
import { CustomLogger } from './common/custom-logger';
import { DbExceptionFilter } from './common/filters/db-exception.filter';
import { requestIdMiddleware } from './common/request-id.middleware';
import { validateProductionEnv } from './config/env-schema';
import { parseConsoleFlag } from './console/console-config';
import { runProductionMigrations } from './db/migrate';
import { applyRuntimeGrants, parseRoleFromUrl } from './db/roles';
import {
  resolveExtensionsBootSnapshot,
  warnOnInvalidExtensionsFlags,
} from './extensions/extensions.config';
import { extensionsCorsDelegate, extensionsIngress } from './extensions/extensions.ingress';
import { fileWritesIngress } from './filesystem/file-writes.ingress';
import { readFilesystemConfig } from './filesystem/filesystem-config';
import { SocketIoAdapter } from './gateway/socket-io.adapter';
import { SocketReservationService } from './gateway/socket-reservation.service';
import {
  resolveMinecraftAccountLinkingBootSnapshot,
  warnOnInvalidMinecraftAccountLinkingFlags,
} from './minecraft-account-linking/minecraft-account-linking.config';
import {
  minecraftAccountLinkingCorsDelegate,
  minecraftAccountLinkingIngress,
} from './minecraft-account-linking/minecraft-account-linking.ingress';
import { readNotificationsConfig } from './notifications/notification-config';
import { notificationsIngress } from './notifications/notifications.ingress';
import {
  resolveOfflinePlayerLinkingBootSnapshot,
  warnOnInvalidOfflinePlayerLinkingFlags,
} from './offline-player-linking/offline-player-linking.config';
import {
  offlinePlayerLinkingCorsDelegate,
  offlinePlayerLinkingIngress,
} from './offline-player-linking/offline-player-linking.ingress';
import {
  resolvePlayerManagementBootSnapshot,
  warnOnInvalidPlayerManagementFlags,
  warnOnUnsupportedPlayerManagementWrites,
} from './player-management/player-management.boot';
import {
  playerManagementCorsDelegate,
  playerManagementIngress,
} from './player-management/player-management.ingress';
import { playerTelemetryIngress } from './player-telemetry/player-telemetry-ingress';
import { parseSchedulerFlag } from './scheduler/scheduler.config';
import { schedulerIngress } from './scheduler/scheduler.ingress';
import { ProcessOwnership } from './servers/process-ownership';
import { RconAdmissionService } from './servers/rcon-admission.service';
import { ShutdownCoordinator } from './servers/shutdown-coordinator';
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

  // Single-process ownership must be proven before any startup hook, listener
  // or RCON admission can run. Contention or unknown state fails closed.
  const databaseUrl = configService.get<string>('DATABASE_URL');
  if (!isTrimmedNonEmptyString(databaseUrl)) {
    Logger.error(
      'Process ownership unavailable: DATABASE_URL is not configured; refusing to start',
      'Bootstrap',
    );
    throw new Error('process ownership unavailable');
  }
  const ownership = new ProcessOwnership({ databaseUrl });
  const ownershipStartup = await ownership.startup();
  if (!ownershipStartup.ok) {
    Logger.error(
      `Process ownership unavailable (${ownershipStartup.reason}); refusing to start HTTP listener and RCON admission`,
      'Bootstrap',
    );
    throw new Error('process ownership unavailable');
  }
  const bootStartedAt = performance.now();
  const playerManagementBoot = resolvePlayerManagementBootSnapshot(configService);
  const minecraftAccountLinkingBoot = resolveMinecraftAccountLinkingBootSnapshot(configService);
  const offlinePlayerLinkingBoot = resolveOfflinePlayerLinkingBootSnapshot(configService);
  const extensionsBoot = resolveExtensionsBootSnapshot(configService);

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
  if (notificationsFlags.smtpInvalidFlag) {
    Logger.warn(
      'SERVER_NOTIFICATIONS_SMTP_ENABLED must be exactly "true" or "false"; email notifications disabled',
      'Bootstrap',
    );
  }
  if (notificationsFlags.webhookInvalidFlag) {
    Logger.warn(
      'SERVER_NOTIFICATIONS_WEBHOOK_ENABLED must be exactly "true" or "false"; webhook notifications disabled',
      'Bootstrap',
    );
  }
  for (const warning of notificationsFlags.warnings) {
    Logger.warn(warning, 'Bootstrap');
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

  const app = await NestFactory.create(
    AppModule.forRoot(
      ownership,
      bootStartedAt,
      playerManagementBoot,
      minecraftAccountLinkingBoot,
      offlinePlayerLinkingBoot,
      extensionsBoot,
    ),
    {
      logger,
    },
  );

  // the only inbound path is the Caddy reverse proxy on the app network:
  // honor X-Forwarded-* from it so protocol/host detection (CSRF same-origin
  // check) and per-client throttling see the real client
  // SAFETY: Nest's HTTP adapter producer exposes Express's set(setting, value) contract;
  // bootstrap consumes that exact method to configure trust proxy.
  const httpAdapter = app.getHttpAdapter().getInstance() as HttpAdapterInstance;
  httpAdapter.set('trust proxy', 1);
  const canonicalOrigin = getCanonicalCorsOrigin(configService);

  // Installed before Nest initializes its body parser; feature-off ingress must
  // not parse bodies, authenticate, or touch telemetry storage.
  app.use(playerTelemetryIngress());
  // Dedicated Extensions subtree: off is a uniform bodyless no-store 404
  // before body parsing/auth/DB/helper/egress; on handles exact GET/OPTIONS
  // precedence and route-scoped CORS before dispatching to the narrow module.
  app.use(
    extensionsIngress({
      enabled: extensionsBoot.enabled,
      writesEnabled: extensionsBoot.writesEnabled,
      canonicalOrigin,
    }),
  );
  // Dedicated Player Management subtree: off is a uniform bodyless no-store
  // 404 before body parsing/auth/DB/Docker; on handles exact GET/OPTIONS
  // precedence and route-scoped CORS before dispatching to the narrow module.
  app.use(playerManagementIngress(playerManagementBoot.enabled, canonicalOrigin));
  app.use(
    schedulerIngress(
      parseSchedulerFlag(configService.get<string>('SERVER_SCHEDULER_ENABLED')).enabled,
    ),
  );
  const filesystemConfig = readFilesystemConfig(configService);
  const notificationsConfig = readNotificationsConfig(configService);
  app.use(notificationsIngress(notificationsConfig.enabled, notificationsConfig.email));
  app.use(
    fileWritesIngress({
      writesEnabled: filesystemConfig.writesEnabled,
      fileManagerEnabled: filesystemConfig.fileManagerEnabled,
    }),
  );
  app.use(
    minecraftAccountLinkingIngress({
      enabled: minecraftAccountLinkingBoot.enabled,
      providerEnabled: minecraftAccountLinkingBoot.providerEnabled,
      canonicalOrigin,
    }),
  );
  app.use(
    offlinePlayerLinkingIngress({
      enabled: offlinePlayerLinkingBoot.enabled,
      canonicalOrigin,
    }),
  );
  app.use(helmet());

  app.use(cookieParser());
  app.use(requestIdMiddleware);

  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );

  app.useGlobalFilters(new DbExceptionFilter());

  const admission = app.get(RconAdmissionService);
  const shutdownCoordinator = new ShutdownCoordinator({
    admission,
    ownership,
    closeApp: () => app.close(),
    logger: {
      error: (message, context) => Logger.error(message, context ?? 'Bootstrap'),
      warn: (message, context) => Logger.warn(message, context ?? 'Bootstrap'),
    },
  });
  let shutdownStarted = false;
  const startShutdown = (reason: 'signal' | 'ownership_lost'): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void shutdownCoordinator.shutdown(reason).then(
      (outcome) => {
        process.exitCode = outcome.exitCode;
        // The clean path leaves no forced exit: after app.close() and ownership
        // teardown there are no ref'd listeners or timers, so the runtime exits
        // naturally with exitCode 0. Unproven drains / close failures keep the
        // lock until the process exits and deliberately terminate non-zero.
        if (outcome.exitCode !== 0) {
          process.exit(outcome.exitCode);
        }
      },
      () => {
        Logger.error('Shutdown failed unexpectedly', 'Bootstrap');
        process.exit(1);
      },
    );
  };
  ownership.onOwnershipLost(() => {
    Logger.error('Process ownership lost; barring admission and shutting down', 'Bootstrap');
    startShutdown('ownership_lost');
  });
  process.once('SIGTERM', () => {
    startShutdown('signal');
  });
  process.once('SIGINT', () => {
    startShutdown('signal');
  });

  warnOnInvalidPlayerManagementFlags(configService);
  warnOnUnsupportedPlayerManagementWrites(playerManagementBoot);
  warnOnInvalidMinecraftAccountLinkingFlags(configService);
  warnOnInvalidOfflinePlayerLinkingFlags(configService);
  warnOnInvalidExtensionsFlags(configService, Logger);

  app.enableCors(
    extensionsCorsDelegate(
      minecraftAccountLinkingCorsDelegate(
        offlinePlayerLinkingCorsDelegate(
          playerManagementCorsDelegate(
            buildCorsOptions(canonicalOrigin, filesystemConfig.fileManagerEnabled),
          ),
        ),
      ),
    ),
  );

  app.useWebSocketAdapter(
    new SocketIoAdapter(app.get(SocketReservationService), configService, app.getHttpServer()),
  );

  app.setGlobalPrefix('api', { exclude: ['/health'] });

  const port = configService.get<number>('PORT', 3000);

  setupSwagger(
    app,
    configService,
    playerManagementBoot.enabled,
    minecraftAccountLinkingBoot,
    offlinePlayerLinkingBoot,
    extensionsBoot,
  );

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
