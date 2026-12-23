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
  for (const path of Object.keys(document.paths)) {
    const lower = path.toLowerCase();
    if (!lower.includes('/files')) continue;
    const filePath = lower.includes('operations') && !filesystem.writesEnabled;
    const managerOnly = !filesystem.fileManagerEnabled;
    if (!filesystem.writesEnabled) delete document.paths[path];
    else if (filePath) delete document.paths[path];
    else if (managerOnly) {
      const item7 = /\/files\/content$/u.test(lower) || /\/files\/operations\//u.test(lower);
      if (!item7) delete document.paths[path];
      else if (document.paths[path] !== undefined) {
        for (const method of Object.keys(document.paths[path])) {
          if (lower.endsWith('/files/content') && method.toLowerCase() === 'put') {
            // item-7 create stays documented; replace is documented as same path.
          }
        }
      }
    }
  }
  SwaggerModule.setup('docs', app, document);
};
