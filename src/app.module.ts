import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AdminModule } from './admin/admin.module';
import { AppController } from './app.controller';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { PermissionsGuard } from './auth/guards/permissions.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { ThrottlerExceptionFilter } from './common/filters/throttler-exception.filter';
import { CsrfOriginGuard } from './common/guards/csrf-origin.guard';
import { ConsoleModule } from './console/console.module';
import { DbModule } from './db/db.module';
import { DockerModule } from './docker/docker.module';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions/extensions.config';
import { ExtensionsModule } from './extensions/extensions.module';
import { FilesystemModule } from './filesystem/filesystem.module';
import { GatewayModule } from './gateway/gateway.module';
import {
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
  resolveMinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking/minecraft-account-linking.config';
import { MinecraftAccountLinkingModule } from './minecraft-account-linking/minecraft-account-linking.module';
import { NotificationsModule } from './notifications/notifications.module';
import {
  OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
  type OfflinePlayerLinkingBootSnapshot,
  resolveOfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking/offline-player-linking.config';
import { OfflinePlayerLinkingModule } from './offline-player-linking/offline-player-linking.module';
import {
  PLAYER_MANAGEMENT_BOOT_SNAPSHOT,
  type PlayerManagementBootSnapshot,
  resolvePlayerManagementBootSnapshot,
} from './player-management/player-management.boot';
import { PlayerManagementModule } from './player-management/player-management.module';
import { PlayerTelemetryModule } from './player-telemetry/player-telemetry.module';
import { RealtimeModule } from './realtime/realtime.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { SchedulerBackupModule } from './scheduler/scheduler-backup.module';
import { PROCESS_OWNERSHIP, type ProcessOwnershipGuard } from './servers/process-ownership';
import { RCON_ADMISSION_OPTIONS } from './servers/rcon-admission.service';
import { ServersModule } from './servers/servers.module';
import { SetupModule } from './setup/setup.module';
import { SystemEventsModule } from './system-events/system-events.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot({
      throttlers: [
        {
          ttl: 60000,
          limit: 10,
        },
      ],
    }),
    DbModule,
    AuditModule,
    SystemEventsModule,
    SetupModule,
    UsersModule,
    AuthModule,
    AdminModule,
    DockerModule,
    ServersModule,
    ConsoleModule,
    NotificationsModule,
    FilesystemModule,
    GatewayModule,
    RealtimeModule,
    PlayerTelemetryModule.register(),
    SchedulerModule.register(),
    SchedulerBackupModule.register(),
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_FILTER,
      useClass: ThrottlerExceptionFilter,
    },
    {
      provide: APP_GUARD,
      useClass: CsrfOriginGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PermissionsGuard,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {
  static forRoot(
    processOwnership: ProcessOwnershipGuard,
    bootStartedAt?: number,
    playerManagementBoot?: PlayerManagementBootSnapshot,
    minecraftAccountLinkingBoot?: MinecraftAccountLinkingBootSnapshot,
    offlinePlayerLinkingBoot?: OfflinePlayerLinkingBootSnapshot,
    extensionsBoot?: ExtensionsBootSnapshot,
  ): DynamicModule {
    const playerManagement =
      playerManagementBoot ??
      resolvePlayerManagementBootSnapshot({
        get: (key) => process.env[key],
      });
    const minecraftAccountLinking =
      minecraftAccountLinkingBoot ??
      resolveMinecraftAccountLinkingBootSnapshot({
        get: (key) => process.env[key],
      });
    const offlinePlayerLinking =
      offlinePlayerLinkingBoot ??
      resolveOfflinePlayerLinkingBootSnapshot({
        get: (key) => process.env[key],
      });
    const extensions =
      extensionsBoot ??
      resolveExtensionsBootSnapshot({
        get: (key) => process.env[key],
      });
    return {
      module: AppModule,
      global: true,
      imports: [
        PlayerManagementModule.register(playerManagement.enabled),
        MinecraftAccountLinkingModule.register(minecraftAccountLinking),
        OfflinePlayerLinkingModule.register(offlinePlayerLinking),
        ExtensionsModule.register(extensions),
      ],
      providers: [
        { provide: PROCESS_OWNERSHIP, useValue: processOwnership },
        {
          provide: RCON_ADMISSION_OPTIONS,
          useValue: { bootStartedAt, allowLegacyUnorderedReserve: false },
        },
        {
          provide: PLAYER_MANAGEMENT_BOOT_SNAPSHOT,
          useValue: playerManagement,
        },
        {
          provide: MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
          useValue: minecraftAccountLinking,
        },
        {
          provide: OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
          useValue: offlinePlayerLinking,
        },
        {
          provide: EXTENSIONS_BOOT_SNAPSHOT,
          useValue: extensions,
        },
      ],
      exports: [
        PROCESS_OWNERSHIP,
        RCON_ADMISSION_OPTIONS,
        PLAYER_MANAGEMENT_BOOT_SNAPSHOT,
        MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
        OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
        EXTENSIONS_BOOT_SNAPSHOT,
      ],
    };
  }
}
