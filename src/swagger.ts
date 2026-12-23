/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions */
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
  filterDocumentForFilesystem(document, readFilesystemConfig(configService));
  SwaggerModule.setup('docs', app, document);
};
