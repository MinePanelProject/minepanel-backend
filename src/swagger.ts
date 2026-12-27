/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions */
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { resolvePanelVersion } from './common/panel-version';
import {
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions/extensions.config';
import { readFilesystemConfig } from './filesystem/filesystem-config';
import {
  type MinecraftAccountLinkingConfig,
  readMinecraftAccountLinkingConfig,
} from './minecraft-account-linking/minecraft-account-linking.config';
import { readNotificationsConfig } from './notifications/notification-config';
import {
  type OfflinePlayerLinkingBootSnapshot,
  resolveOfflinePlayerLinkingBootSnapshot,
} from './offline-player-linking/offline-player-linking.config';
import { readPlayerManagementConfig } from './player-management/player-management.config';

export const resolveSwaggerEnabled = (
  configured: string | undefined,
  nodeEnv: string | undefined,
): boolean => {
  if (configured === 'true') return true;
  if (configured === 'false') return false;
  return nodeEnv !== 'production';
};

export const filterDocumentForFilesystem = (
  document: { paths: Record<string, object | undefined> },
  filesystem: { writesEnabled: boolean; fileManagerEnabled: boolean },
): void => {
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!lower.includes('/files')) continue;
    const pathItem = document.paths[filePath];
    if (!filesystem.writesEnabled) {
      delete document.paths[filePath];
      continue;
    }
    if (filesystem.fileManagerEnabled) continue;
    const isContent = lower.endsWith('/files/content');
    const isOperation = /\/files\/operations\/[^/]+$/u.test(lower);
    if (isContent) {
      if (pathItem !== undefined) {
        Reflect.deleteProperty(pathItem, 'get');
        Reflect.deleteProperty(pathItem, 'delete');
        Reflect.deleteProperty(pathItem, 'patch');
        Reflect.deleteProperty(pathItem, 'head');
      }
      continue;
    }
    if (isOperation) continue;
    delete document.paths[filePath];
  }
};

export const filterDocumentForPlayerManagement = (
  document: { paths: Record<string, object | undefined> },
  enabled: boolean,
): void => {
  const allowedPath = /(?:^|\/)servers\/\{[^}]+\}\/player-management\/(?:online|whitelist)$/u;
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!/\/player-management(?:\/|$)/u.test(lower)) continue;
    if (!enabled || !allowedPath.test(lower)) {
      delete document.paths[filePath];
      continue;
    }
    const pathItem = document.paths[filePath];
    if (pathItem === undefined || pathItem === null || Array.isArray(pathItem)) {
      delete document.paths[filePath];
      continue;
    }
    for (const method of Object.keys(pathItem)) {
      if (method !== 'get') Reflect.deleteProperty(pathItem, method);
    }
    if (Object.keys(pathItem).length === 0) delete document.paths[filePath];
  }
};

export const filterDocumentForNotifications = (
  document: { paths: Record<string, object | undefined> },
  config: { enabled: boolean; email: boolean },
): void => {
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!/\/notifications(?:\/|$)/u.test(lower)) continue;
    const isEmail = /\/notifications\/email(?:\/|$)/u.test(lower);
    if (!config.enabled || (isEmail && !config.email)) delete document.paths[filePath];
  }
};

export const filterDocumentForMinecraftAccountLinking = (
  document: { paths: Record<string, object | undefined> },
  config: Pick<MinecraftAccountLinkingConfig, 'enabled' | 'providerEnabled'>,
): void => {
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!/\/me\/minecraft-account(?:\/|$)/u.test(lower)) continue;
    const providerOnly = /\/me\/minecraft-account\/(?:start|callback|preview|confirm)$/u.test(
      lower,
    );
    if (!config.enabled || (providerOnly && !config.providerEnabled)) {
      delete document.paths[filePath];
    }
  }
};

export const filterDocumentForOfflinePlayerLinking = (
  document: { paths: Record<string, object | undefined> },
  config: Pick<OfflinePlayerLinkingBootSnapshot, 'enabled'>,
): void => {
  if (config.enabled) return;
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (/\/me\/offline-player-links(?:\/|$)/u.test(lower)) delete document.paths[filePath];
  }
};

export const filterDocumentForExtensions = (
  document: { paths: Record<string, object | undefined> },
  config: Pick<ExtensionsBootSnapshot, 'enabled'> &
    Partial<Pick<ExtensionsBootSnapshot, 'writesEnabled'>>,
): void => {
  const writesEnabled = config.writesEnabled === true;
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!/\/extensions(?:\/|$)/u.test(lower)) continue;
    if (!config.enabled) {
      delete document.paths[filePath];
      continue;
    }
    const pathItem = document.paths[filePath];
    if (pathItem === undefined || pathItem === null || Array.isArray(pathItem)) {
      delete document.paths[filePath];
      continue;
    }
    const writableOperationsPath = /^\/api\/servers\/\{[^}]+\}\/extensions\/operations$/u.test(
      lower,
    );
    for (const method of Object.keys(pathItem)) {
      if (method === 'get') continue;
      if (writesEnabled && method === 'post' && writableOperationsPath) continue;
      Reflect.deleteProperty(pathItem, method);
    }
    if (Object.keys(pathItem).length === 0) delete document.paths[filePath];
  }
};

export const setupSwagger = (
  app: INestApplication,
  configService: ConfigService,
  playerManagementEnabled?: boolean,
  minecraftAccountLinking?: Pick<MinecraftAccountLinkingConfig, 'enabled' | 'providerEnabled'>,
  offlinePlayerLinking?: Pick<OfflinePlayerLinkingBootSnapshot, 'enabled'>,
  extensions?: Pick<ExtensionsBootSnapshot, 'enabled' | 'writesEnabled'>,
): void => {
  const enabled = resolveSwaggerEnabled(
    configService.get<string>('SWAGGER_ENABLED'),
    configService.get<string>('NODE_ENV'),
  );
  if (!enabled) return;
  const playerManagement =
    playerManagementEnabled ?? readPlayerManagementConfig(configService).enabled;
  const minecraftLinking =
    minecraftAccountLinking ?? readMinecraftAccountLinkingConfig(configService);
  const offlineLinking =
    offlinePlayerLinking ?? resolveOfflinePlayerLinkingBootSnapshot(configService);
  const extensionsConfig = extensions ?? resolveExtensionsBootSnapshot(configService);

  const builder = new DocumentBuilder()
    .setTitle(`${configService.get<string>('PANEL_NAME', 'MinePanel')} API`)
    .setDescription(
      configService.get<string>('PANEL_DESCRIPTION', 'Minecraft server management panel API'),
    )
    .setVersion(resolvePanelVersion(configService.get<string>('PANEL_VERSION')))
    .addBearerAuth();
  if (
    playerManagement ||
    minecraftLinking.enabled ||
    offlineLinking.enabled ||
    extensionsConfig.enabled
  ) {
    builder.addCookieAuth('access_token');
  }
  const config = builder.build();

  const document = SwaggerModule.createDocument(app, config);
  filterDocumentForFilesystem(document, readFilesystemConfig(configService));
  filterDocumentForPlayerManagement(document, playerManagement);
  filterDocumentForNotifications(document, readNotificationsConfig(configService));
  filterDocumentForMinecraftAccountLinking(document, minecraftLinking);
  filterDocumentForOfflinePlayerLinking(document, offlineLinking);
  filterDocumentForExtensions(document, extensionsConfig);
  SwaggerModule.setup('docs', app, document);
};
