import { Controller, Get, HttpCode, HttpStatus, Inject, Optional, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import type { Response } from 'express';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { readFilesystemConfig } from 'src/filesystem/filesystem-config';
import { readNotificationsConfig } from 'src/notifications/notification-config';
import { Public } from './common/decorators/public.decorator';
import { resolvePanelVersion } from './common/panel-version';
import { parseConsoleFlag } from './console/console-config';
import { DockerService } from './docker/docker.service';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions/extensions.config';
import {
  MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT,
  type MinecraftAccountLinkingBootSnapshot,
  resolveMinecraftAccountLinkingBootSnapshot,
} from './minecraft-account-linking/minecraft-account-linking.config';
import {
  OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT,
  type OfflinePlayerLinkingBootSnapshot,
  resolveOfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking/offline-player-linking.config';
import {
  PLAYER_MANAGEMENT_BOOT_SNAPSHOT,
  type PlayerManagementBootSnapshot,
  resolvePlayerManagementBootSnapshot,
} from './player-management/player-management.boot';
import { parsePlayerTelemetryFlag } from './player-telemetry/player-telemetry.config';
import { parseSchedulerFlag } from './scheduler/scheduler.config';
import { backupAdmissionEnabled } from './scheduler/scheduler-task-registry';

export const PANEL_PROTOCOL_VERSION = 1;

export interface PanelCapabilities {
  auth: {
    partitionedCookies: boolean;
    pkceAuthorizationCode: boolean;
    googleOAuth: boolean;
  };
  realtime: {
    websocketTicket: boolean;
    consoleStream: boolean;
  };
  servers: {
    requestableDiscovery: boolean;
    consoleCommands: boolean;
    backups: boolean;
    backupDownload: boolean;
    backupRestore: boolean;
    playerTelemetry: boolean;
    playerStatsHistory: boolean;
    playerManagement: boolean;
    playerManagementWrites: boolean;
    scheduler: boolean;
    filesystemWrites: boolean;
    fileManager: boolean;
    schedulerBackup: boolean;
    notifications: { inApp: boolean; email: boolean; webhook: boolean };
    extensions?: { version: 1; manage: boolean; writes: boolean };
  };
  identity?: {
    minecraftAccountLinking?: {
      version: 1;
      manage: boolean;
      microsoftProof: boolean;
    };
    offlinePlayerUuidLinking?: {
      version: 1;
      manage: boolean;
      claims: boolean;
    };
  };
}

export interface PanelInfo {
  name: string;
  version: string;
  api: { protocolVersion: number };
  capabilities: PanelCapabilities;
}

@ApiTags('api')
@Controller()
export class AppController {
  private readonly playerManagementEnabled: boolean;
  private readonly minecraftAccountLinking: MinecraftAccountLinkingBootSnapshot;
  private readonly offlinePlayerLinking: OfflinePlayerLinkingBootSnapshot;
  private readonly extensions: ExtensionsBootSnapshot;

  constructor(
    private configService: ConfigService,
    private dockerService: DockerService,
    @Inject(DRIZZLE) private db: DrizzleDB,
    @Optional()
    @Inject(PLAYER_MANAGEMENT_BOOT_SNAPSHOT)
    playerManagementBoot?: PlayerManagementBootSnapshot,
    @Optional()
    @Inject(MINECRAFT_ACCOUNT_LINKING_BOOT_SNAPSHOT)
    minecraftAccountLinkingBoot?: MinecraftAccountLinkingBootSnapshot,
    @Optional()
    @Inject(OFFLINE_PLAYER_LINKING_BOOT_SNAPSHOT)
    offlinePlayerLinkingBoot?: OfflinePlayerLinkingBootSnapshot,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    extensionsBoot?: ExtensionsBootSnapshot,
  ) {
    this.playerManagementEnabled = (
      playerManagementBoot ?? resolvePlayerManagementBootSnapshot(configService)
    ).enabled;
    this.minecraftAccountLinking =
      minecraftAccountLinkingBoot ?? resolveMinecraftAccountLinkingBootSnapshot(configService);
    this.offlinePlayerLinking =
      offlinePlayerLinkingBoot ?? resolveOfflinePlayerLinkingBootSnapshot(configService);
    this.extensions = extensionsBoot ?? resolveExtensionsBootSnapshot(configService);
  }

  @Public()
  @ApiOperation({
    summary: 'Panel metadata and capability discovery (protocol 1); name/version are display-only',
  })
  @ApiResponse({ status: 200, description: 'Protocol-1 panel info with capability flags' })
  @HttpCode(HttpStatus.OK)
  @Get('info')
  getInfo(@Res({ passthrough: true }) res: Pick<Response, 'setHeader'>): PanelInfo {
    res.setHeader('Cache-Control', 'no-store');

    const filesystem = readFilesystemConfig(this.configService);
    const notifications = readNotificationsConfig(this.configService);
    const capabilities: PanelCapabilities = {
      auth: {
        partitionedCookies: true,
        pkceAuthorizationCode: false,
        googleOAuth: Boolean(this.configService.get<string>('GOOGLE_CLIENT_ID')?.trim()),
      },
      realtime: {
        websocketTicket: false,
        consoleStream: parseConsoleFlag(
          this.configService.get<string>('SERVER_CONSOLE_STREAM_ENABLED'),
        ).enabled,
      },
      servers: {
        requestableDiscovery: true,
        consoleCommands: parseConsoleFlag(this.configService.get<string>('SERVER_CONSOLE_ENABLED'))
          .enabled,
        backups: filesystem.enabled,
        backupDownload: filesystem.enabled,
        backupRestore: filesystem.enabled && filesystem.restoreEnabled,
        playerTelemetry: parsePlayerTelemetryFlag(
          this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'),
        ).enabled,
        playerStatsHistory: parsePlayerTelemetryFlag(
          this.configService.get<string>('SERVER_PLAYER_TELEMETRY_ENABLED'),
        ).enabled,
        playerManagement: this.playerManagementEnabled,
        playerManagementWrites: false,
        scheduler: parseSchedulerFlag(this.configService.get<string>('SERVER_SCHEDULER_ENABLED'))
          .enabled,
        filesystemWrites: filesystem.writesEnabled,
        fileManager: filesystem.fileManagerEnabled,
        schedulerBackup: backupAdmissionEnabled(this.configService),
        notifications: {
          inApp: notifications.enabled,
          email: notifications.email,
          webhook: notifications.webhook,
        },
      },
    };
    if (this.extensions.enabled) {
      capabilities.servers.extensions = {
        version: 1,
        manage: true,
        writes: this.extensions.writesEnabled,
      };
    }
    if (this.minecraftAccountLinking.enabled || this.offlinePlayerLinking.enabled) {
      capabilities.identity = {};
      if (this.minecraftAccountLinking.enabled) {
        capabilities.identity.minecraftAccountLinking = {
          version: 1,
          manage: true,
          microsoftProof: this.minecraftAccountLinking.providerEnabled,
        };
      }
      if (this.offlinePlayerLinking.enabled) {
        capabilities.identity.offlinePlayerUuidLinking = {
          version: 1,
          manage: true,
          claims: this.offlinePlayerLinking.claimsEnabled,
        };
      }
    }
    return {
      name: this.configService.get<string>('PANEL_NAME', 'MinePanel'),
      version: resolvePanelVersion(this.configService.get<string>('PANEL_VERSION')),
      api: { protocolVersion: PANEL_PROTOCOL_VERSION },
      capabilities,
    };
  }

  @Public()
  @ApiOperation({ summary: 'Liveness check (db + docker status)' })
  @Get('health')
  async getHealth(@Res({ passthrough: true }) res: Pick<Response, 'status'>) {
    const db = this.db
      .execute(sql`SELECT 1`)
      .then(() => 'ok' as const)
      .catch(() => 'error' as const);
    const docker = this.dockerService.ping().then((ok) => (ok ? 'ok' : 'error'));

    const [dbStatus, dockerStatus] = await Promise.all([db, docker]);
    const healthy = dbStatus === 'ok' && dockerStatus === 'ok';

    res.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);

    return {
      status: healthy ? 'ok' : 'degraded',
      db: dbStatus,
      docker: dockerStatus,
      version: resolvePanelVersion(this.configService.get<string>('PANEL_VERSION')),
    };
  }
}
