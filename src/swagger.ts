import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { resolvePanelVersion } from './common/panel-version';
import { readFilesystemConfig } from './filesystem/filesystem-config';

export const resolveSwaggerEnabled = (
  configured: string | undefined,
  nodeEnv: string | undefined,
): boolean => {
  if (configured === 'true') return true;
  if (configured === 'false') return false;
  return nodeEnv !== 'production';
};

export const setupSwagger = (app: INestApplication, configService: ConfigService): void => {
  const enabled = resolveSwaggerEnabled(
    configService.get<string>('SWAGGER_ENABLED'),
    configService.get<string>('NODE_ENV'),
  );
  if (!enabled) return;

  const config = new DocumentBuilder()
    .setTitle(`${configService.get<string>('PANEL_NAME', 'MinePanel')} API`)
    .setDescription(
      configService.get<string>('PANEL_DESCRIPTION', 'Minecraft server management panel API'),
    )
    .setVersion(resolvePanelVersion(configService.get<string>('PANEL_VERSION')))
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);
  const filesystem = readFilesystemConfig(configService);
  for (const filePath of Object.keys(document.paths)) {
    const lower = filePath.toLowerCase();
    if (!lower.includes('/files')) continue;
    if (!filesystem.writesEnabled) {
      delete document.paths[filePath];
      continue;
    }
    if (filesystem.fileManagerEnabled) continue;
    const item7 = /\/files\/content$/u.test(lower) || /\/files\/operations\/[^/]+$/u.test(lower);
    if (!item7) {
      delete document.paths[filePath];
      continue;
    }
    const pathItem = document.paths[filePath];
    if (pathItem !== undefined && /\/files\/content$/u.test(lower)) {
      delete pathItem.delete;
      delete pathItem.get;
      delete pathItem.patch;
    }
  }
  SwaggerModule.setup('docs', app, document);
};
