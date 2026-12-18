import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { resolvePanelVersion } from './common/panel-version';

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
  SwaggerModule.setup('docs', app, document);
};
